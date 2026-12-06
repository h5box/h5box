/* Minimal TCP JSON-lines client for PhotoCraft --control inside h5box. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc != 2) {
    fprintf(stderr, "usage: ctl <port>\n");
    return 2;
  }
  int port = atoi(argv[1]);
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) {
    perror("socket");
    return 1;
  }
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("connect");
    close(fd);
    return 1;
  }
  FILE *sock_r = fdopen(dup(fd), "r");
  FILE *sock_w = fdopen(fd, "w");
  if (!sock_r || !sock_w) return 1;
  char *line = NULL;
  size_t cap = 0;
  ssize_t n;
  while ((n = getline(&line, &cap, stdin)) > 0) {
    if (fwrite(line, 1, (size_t)n, sock_w) != (size_t)n || fflush(sock_w) != 0) break;
    char *reply = NULL;
    size_t rcap = 0;
    ssize_t rn = getline(&reply, &rcap, sock_r);
    if (rn <= 0) {
      free(reply);
      break;
    }
    fwrite(reply, 1, (size_t)rn, stdout);
    fflush(stdout);
    free(reply);
  }
  free(line);
  fclose(sock_w);
  fclose(sock_r);
  return 0;
}
