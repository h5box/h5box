/*
 * tlsproxy: HTTPS for test servers in a box, made with Mbed TLS (the TLS
 * library curl and git use there). build-curl.sh builds it next to curl.
 *
 *   tlsproxy ca DIR NAME...
 *   tlsproxy serve [-v] DIR [ADDR:]PORT HOST:PORT
 *
 * `ca` makes a test certificate authority: DIR/ca.crt (self-signed) and a
 * server certificate signed by it, DIR/server.crt with its key
 * DIR/server.key (ECDSA P-256, valid until 2099). The NAMEs, DNS names or
 * IPv4 addresses, go into the server certificate's subjectAltName. Every run
 * makes a new CA, so a second DIR is a CA that clients must not trust.
 *
 * `serve` accepts TLS connections on PORT (all addresses unless ADDR is
 * given) with DIR's server certificate, and relays what it decrypts to the
 * plain TCP server at HOST:PORT and back: a TLS terminator in front of an
 * HTTP server (BusyBox httpd, say). It prints one line to stderr once it
 * listens and then runs until killed, one child process per connection as in
 * Mbed TLS's programs/ssl/ssl_fork_server.c; -v reports failed handshakes.
 * A client that does not begin with a TLS handshake is relayed unencrypted
 * (a portal previews the port that way).
 */
#include <arpa/inet.h>
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "mbedtls/error.h"
#include "mbedtls/net_sockets.h"
#include "mbedtls/pk.h"
#include "mbedtls/ssl.h"
#include "mbedtls/x509_crt.h"
#include "psa/crypto.h"

static const char *prog = "tlsproxy";

/* Reports an Mbed TLS error code, or errno for -1. */
static void fail(const char *what, int ret) {
  char msg[160];
  if (ret == -1) {
    fprintf(stderr, "%s: %s: %s\n", prog, what, strerror(errno));
    return;
  }
  mbedtls_strerror(ret, msg, sizeof msg);
  fprintf(stderr, "%s: %s: %s (-0x%04x)\n", prog, what, msg, (unsigned)-ret);
}

/* --- ca ------------------------------------------------------------------ */

/* A fresh ECDSA P-256 key pair in a PK context. */
static int make_key(mbedtls_pk_context *pk) {
  psa_key_attributes_t attr = PSA_KEY_ATTRIBUTES_INIT;
  psa_key_id_t id = 0;
  psa_set_key_type(&attr, PSA_KEY_TYPE_ECC_KEY_PAIR(PSA_ECC_FAMILY_SECP_R1));
  psa_set_key_bits(&attr, 256);
  psa_set_key_usage_flags(&attr, PSA_KEY_USAGE_SIGN_HASH | PSA_KEY_USAGE_SIGN_MESSAGE |
                                     PSA_KEY_USAGE_VERIFY_HASH | PSA_KEY_USAGE_EXPORT);
  psa_set_key_algorithm(&attr, PSA_ALG_ECDSA(PSA_ALG_SHA_256));
  psa_status_t st = psa_generate_key(&attr, &id);
  if (st != PSA_SUCCESS) {
    fprintf(stderr, "%s: psa_generate_key: %d\n", prog, (int)st);
    return -1;
  }
  int ret = mbedtls_pk_copy_from_psa(id, pk);
  psa_destroy_key(id);
  if (ret != 0) fail("mbedtls_pk_copy_from_psa", ret);
  return ret;
}

static int write_file(const char *dir, const char *name, const unsigned char *data, int mode) {
  char path[4096];
  snprintf(path, sizeof path, "%s/%s", dir, name);
  FILE *f = fopen(path, "w");
  if (!f || fputs((const char *)data, f) < 0 || fclose(f) != 0) {
    fprintf(stderr, "%s: %s: %s\n", prog, path, strerror(errno));
    return -1;
  }
  chmod(path, mode);
  return 0;
}

/* Writes a certificate for `subject` (with `subject_key`) signed by `issuer`. */
static int make_cert(unsigned char *pem, size_t size, const char *subject, mbedtls_pk_context *subject_key,
                     const char *issuer, mbedtls_pk_context *issuer_key, int is_ca,
                     const mbedtls_x509_san_list *san) {
  mbedtls_x509write_cert crt;
  unsigned char serial[16];
  int ret;
  mbedtls_x509write_crt_init(&crt);
  mbedtls_x509write_crt_set_version(&crt, MBEDTLS_X509_CRT_VERSION_3);
  mbedtls_x509write_crt_set_md_alg(&crt, MBEDTLS_MD_SHA256);
  mbedtls_x509write_crt_set_subject_key(&crt, subject_key);
  mbedtls_x509write_crt_set_issuer_key(&crt, issuer_key);
  /* A random positive serial number, as RFC 5280 asks. */
  psa_generate_random(serial, sizeof serial);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  if ((ret = mbedtls_x509write_crt_set_serial_raw(&crt, serial, sizeof serial)) != 0 ||
      (ret = mbedtls_x509write_crt_set_subject_name(&crt, subject)) != 0 ||
      (ret = mbedtls_x509write_crt_set_issuer_name(&crt, issuer)) != 0 ||
      (ret = mbedtls_x509write_crt_set_validity(&crt, "20250101000000", "20991231235959")) != 0 ||
      (ret = mbedtls_x509write_crt_set_basic_constraints(&crt, is_ca, is_ca ? 0 : -1)) != 0 ||
      (ret = mbedtls_x509write_crt_set_subject_key_identifier(&crt)) != 0 ||
      (ret = mbedtls_x509write_crt_set_authority_key_identifier(&crt)) != 0 ||
      (ret = mbedtls_x509write_crt_set_key_usage(
           &crt, is_ca ? MBEDTLS_X509_KU_KEY_CERT_SIGN | MBEDTLS_X509_KU_CRL_SIGN : MBEDTLS_X509_KU_DIGITAL_SIGNATURE)) !=
          0 ||
      (san && (ret = mbedtls_x509write_crt_set_subject_alternative_name(&crt, san)) != 0) ||
      (ret = mbedtls_x509write_crt_pem(&crt, pem, size)) != 0) {
    fail("writing a certificate", ret);
  }
  mbedtls_x509write_crt_free(&crt);
  return ret;
}

static int cmd_ca(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s ca DIR NAME...\n", prog);
    return 2;
  }
  const char *dir = argv[0];
  unsigned char pem[8192];
  unsigned char ips[64][4];
  mbedtls_x509_san_list san[64];
  int n = argc - 1 > 64 ? 64 : argc - 1;
  for (int i = 0; i < n; i++) {
    const char *name = argv[i + 1];
    san[i].next = i + 1 < n ? &san[i + 1] : NULL;
    memset(&san[i].node, 0, sizeof san[i].node);
    if (inet_pton(AF_INET, name, ips[i]) == 1) {
      san[i].node.type = MBEDTLS_X509_SAN_IP_ADDRESS;
      san[i].node.san.unstructured_name.p = ips[i];
      san[i].node.san.unstructured_name.len = 4;
    } else {
      san[i].node.type = MBEDTLS_X509_SAN_DNS_NAME;
      san[i].node.san.unstructured_name.p = (unsigned char *)name;
      san[i].node.san.unstructured_name.len = strlen(name);
    }
  }
  char subject[300];
  snprintf(subject, sizeof subject, "CN=%.200s,O=h5box test", argv[1]);
  const char *ca_name = "CN=h5box test CA,O=h5box test";

  mbedtls_pk_context ca_key, key;
  mbedtls_pk_init(&ca_key);
  mbedtls_pk_init(&key);
  int ret = 1;
  if (make_key(&ca_key) != 0 || make_key(&key) != 0) goto out;
  if (make_cert(pem, sizeof pem, ca_name, &ca_key, ca_name, &ca_key, 1, NULL) != 0 ||
      write_file(dir, "ca.crt", pem, 0644) != 0)
    goto out;
  if (make_cert(pem, sizeof pem, subject, &key, ca_name, &ca_key, 0, san) != 0 ||
      write_file(dir, "server.crt", pem, 0644) != 0)
    goto out;
  if ((ret = mbedtls_pk_write_key_pem(&key, pem, sizeof pem)) != 0) {
    fail("mbedtls_pk_write_key_pem", ret);
    ret = 1;
    goto out;
  }
  ret = write_file(dir, "server.key", pem, 0600) != 0;
out:
  mbedtls_pk_free(&ca_key);
  mbedtls_pk_free(&key);
  return ret;
}

/* --- serve --------------------------------------------------------------- */

static int verbose;

/* Splits "[ADDR:]PORT" or "HOST:PORT" at the last colon. */
static void split_address(char *spec, const char **host, const char **port) {
  char *colon = strrchr(spec, ':');
  if (colon) {
    *colon = '\0';
    *host = spec;
    *port = colon + 1;
  } else {
    *host = NULL;
    *port = spec;
  }
}

static int ssl_write_all(mbedtls_ssl_context *ssl, const unsigned char *buf, size_t len) {
  while (len > 0) {
    int ret = mbedtls_ssl_write(ssl, buf, len);
    if (ret == MBEDTLS_ERR_SSL_WANT_READ || ret == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
    if (ret < 0) return ret;
    buf += ret;
    len -= ret;
  }
  return 0;
}

static int write_all(int fd, const unsigned char *buf, size_t len) {
  while (len > 0) {
    ssize_t n = write(fd, buf, len);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    buf += n;
    len -= n;
  }
  return 0;
}

/*
 * Copies bytes between the client, through TLS unless `ssl` is NULL, and the
 * server, until the server closes its side.
 */
static void pump(mbedtls_ssl_context *ssl, int client, int server) {
  static unsigned char buf[16384];
  int client_open = 1, ret;
  for (;;) {
    /* Records already decrypted wait in Mbed TLS, not in the socket. */
    if (!client_open || !ssl || mbedtls_ssl_get_bytes_avail(ssl) == 0) {
      struct pollfd fds[2] = {{client, POLLIN, 0}, {server, POLLIN, 0}};
      if (poll(fds + !client_open, 2 - !client_open, -1) < 0) {
        if (errno == EINTR) continue;
        return;
      }
      if (fds[1].revents) {
        ssize_t n = read(server, buf, sizeof buf);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return; /* the server is done: so is the connection */
        ret = ssl ? ssl_write_all(ssl, buf, n) : write_all(client, buf, n);
        if (ret != 0) {
          if (verbose) fail("writing to the client", ret);
          return;
        }
        continue;
      }
      if (!client_open || !fds[0].revents) continue;
    }
    if (ssl) {
      ret = mbedtls_ssl_read(ssl, buf, sizeof buf);
      if (ret == MBEDTLS_ERR_SSL_WANT_READ || ret == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
      if (ret == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY) ret = 0;
    } else {
      ret = read(client, buf, sizeof buf);
      if (ret < 0 && errno == EINTR) continue;
    }
    if (ret < 0) {
      if (verbose) fail("reading from the client", ret);
      return;
    }
    if (ret == 0) {
      /* The client closed its side: let the server finish its answer. */
      client_open = 0;
      shutdown(server, SHUT_WR);
      continue;
    }
    if (write_all(server, buf, ret) != 0) return;
  }
}

/*
 * One connection, in its own process: the TLS handshake, then relay both
 * ways. A client that does not start with a TLS handshake record (0x16) is
 * relayed as it is: an h5box portal previews every listening port with plain
 * HTTP, and gets the server's page instead of an error.
 */
static int relay(mbedtls_net_context *client, mbedtls_ssl_config *conf, const char *host, const char *port) {
  mbedtls_ssl_context ssl;
  mbedtls_net_context backend;
  unsigned char first;
  ssize_t n;
  int ret;
  while ((n = recv(client->fd, &first, 1, MSG_PEEK)) < 0 && errno == EINTR) {
  }
  if (n <= 0) return 1;
  mbedtls_ssl_init(&ssl);
  mbedtls_net_init(&backend);
  if (first == 0x16) {
    if ((ret = mbedtls_ssl_setup(&ssl, conf)) != 0) {
      fail("mbedtls_ssl_setup", ret);
      return 1;
    }
    mbedtls_ssl_set_bio(&ssl, client, mbedtls_net_send, mbedtls_net_recv, NULL);
    while ((ret = mbedtls_ssl_handshake(&ssl)) != 0) {
      if (ret != MBEDTLS_ERR_SSL_WANT_READ && ret != MBEDTLS_ERR_SSL_WANT_WRITE) {
        /* A client that does not trust the certificate ends up here. */
        if (verbose) fail("handshake", ret);
        return 1;
      }
    }
  }
  if ((ret = mbedtls_net_connect(&backend, host, port, MBEDTLS_NET_PROTO_TCP)) != 0) {
    fail("connecting to the server", ret);
  } else {
    pump(first == 0x16 ? &ssl : NULL, client->fd, backend.fd);
  }
  if (first == 0x16) mbedtls_ssl_close_notify(&ssl);
  mbedtls_net_free(&backend);
  mbedtls_ssl_free(&ssl);
  return ret != 0;
}

static int cmd_serve(int argc, char **argv) {
  if (argc > 0 && strcmp(argv[0], "-v") == 0) {
    verbose = 1;
    argc--;
    argv++;
  }
  if (argc != 3) {
    fprintf(stderr, "usage: %s serve [-v] DIR [ADDR:]PORT HOST:PORT\n", prog);
    return 2;
  }
  const char *dir = argv[0], *bind_ip, *bind_port, *host, *port;
  split_address(argv[1], &bind_ip, &bind_port);
  split_address(argv[2], &host, &port);
  if (!host) {
    fprintf(stderr, "%s: the server address must be HOST:PORT\n", prog);
    return 2;
  }

  char path[4096];
  mbedtls_x509_crt crt;
  mbedtls_pk_context key;
  mbedtls_ssl_config conf;
  mbedtls_net_context listener, client;
  int ret;
  mbedtls_x509_crt_init(&crt);
  mbedtls_pk_init(&key);
  mbedtls_ssl_config_init(&conf);
  mbedtls_net_init(&listener);
  snprintf(path, sizeof path, "%s/server.crt", dir);
  if ((ret = mbedtls_x509_crt_parse_file(&crt, path)) != 0) {
    fail(path, ret);
    return 1;
  }
  snprintf(path, sizeof path, "%s/server.key", dir);
  if ((ret = mbedtls_pk_parse_keyfile(&key, path, NULL)) != 0) {
    fail(path, ret);
    return 1;
  }
  if ((ret = mbedtls_ssl_config_defaults(&conf, MBEDTLS_SSL_IS_SERVER, MBEDTLS_SSL_TRANSPORT_STREAM,
                                         MBEDTLS_SSL_PRESET_DEFAULT)) != 0 ||
      (ret = mbedtls_ssl_conf_own_cert(&conf, &crt, &key)) != 0) {
    fail("configuring TLS", ret);
    return 1;
  }
  if ((ret = mbedtls_net_bind(&listener, bind_ip, bind_port, MBEDTLS_NET_PROTO_TCP)) != 0) {
    fail("listening", ret);
    return 1;
  }
  /* A client that goes away must not take its process down before it logs. */
  signal(SIGPIPE, SIG_IGN);
  fprintf(stderr, "%s: listening on %s:%s for %s:%s\n", prog, bind_ip ? bind_ip : "*", bind_port, host, port);

  for (;;) {
    mbedtls_net_init(&client);
    ret = mbedtls_net_accept(&listener, &client, NULL, 0, NULL);
    while (waitpid(-1, NULL, WNOHANG) > 0) {
    }
    if (ret != 0) {
      fail("accepting a connection", ret);
      continue;
    }
    pid_t pid = fork();
    if (pid < 0) {
      fprintf(stderr, "%s: fork: %s\n", prog, strerror(errno));
    } else if (pid == 0) {
      /* Close, not mbedtls_net_free(): that shuts the socket down for the
         other process too. */
      mbedtls_net_close(&listener);
      ret = relay(&client, &conf, host, port);
      mbedtls_net_free(&client);
      _exit(ret);
    }
    mbedtls_net_close(&client);
  }
}

int main(int argc, char **argv) {
  psa_status_t st = psa_crypto_init();
  if (st != PSA_SUCCESS) {
    fprintf(stderr, "%s: psa_crypto_init: %d\n", prog, (int)st);
    return 1;
  }
  if (argc >= 2 && strcmp(argv[1], "ca") == 0) return cmd_ca(argc - 2, argv + 2);
  if (argc >= 2 && strcmp(argv[1], "serve") == 0) return cmd_serve(argc - 2, argv + 2);
  fprintf(stderr,
          "usage: %s ca DIR NAME...                       make a test CA and a server certificate\n"
          "       %s serve [-v] DIR [ADDR:]PORT HOST:PORT    TLS in front of a TCP server\n",
          prog, prog);
  return 2;
}
