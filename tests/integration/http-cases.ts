// HTTP and HTTPS scenarios for curl and git, as BusyBox shell scripts with
// the exact output each prints. The same cases run under Node (curl.test.ts,
// git-http.test.ts) and in Chromium (tests/e2e/steps/40-http.mjs).
//
// By default they talk to servers in the box: BusyBox httpd serving the
// document root of http-fixture.sh, and tlsproxy (built by build-curl.sh with
// Mbed TLS) in front of it with a test CA. The scripts only see URLs and CA
// files (netVars), so the same cases run against servers outside the box:
// run http-fixture.sh there, serve its document root with a CGI-capable
// server (BusyBox httpd works), put TLS in front of it with a certificate
// from a CA of your own, and set the H5BOX_NET_* variables (netTarget).

/** Where the cases send their requests. */
export interface NetTarget {
  /** Base URL of the plain HTTP server, e.g. http://box.test:18080. */
  http: string;
  /** Base URL of the same server over TLS, by a name its certificate has. */
  https: string;
  /** The TLS server by a name or address its certificate does not have. */
  wrongName: string;
  /** The CA certificate (PEM) that signed the TLS server's certificate; null for the in-box servers. */
  ca: string | null;
  /** Whether the servers run in the box (netSetup starts them). */
  local: boolean;
}

/**
 * The servers to test against: the in-box ones unless H5BOX_NET_HTTP names
 * an outside server that serves http-fixture.sh's document root:
 *   H5BOX_NET_HTTP=http://203.0.113.7:8080
 *   H5BOX_NET_HTTPS=https://h5box-test.example.org:8443
 *   H5BOX_NET_WRONG_NAME=https://203.0.113.7:8443   (the same server, by a name not in its certificate)
 *   H5BOX_NET_CA=/path/to/ca.crt                     (on the host; the test copies it into the box)
 */
export function netTarget(env: Record<string, string | undefined>, readFile: (path: string) => string): NetTarget {
  if (!env.H5BOX_NET_HTTP) {
    return {
      http: 'http://box.test:18080',
      https: 'https://box.test:18443',
      wrongName: 'https://wrong.test:18443',
      ca: null,
      local: true,
    };
  }
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} must be set together with H5BOX_NET_HTTP`);
    return v.replace(/\/+$/, '');
  };
  return {
    http: need('H5BOX_NET_HTTP'),
    https: need('H5BOX_NET_HTTPS'),
    wrongName: need('H5BOX_NET_WRONG_NAME'),
    ca: readFile(need('H5BOX_NET_CA')),
    local: false,
  };
}

/** The box's directory for the test: CAs, http-fixture.sh, the in-box servers' files. */
export const NET_DIR = '/tmp/net';

/** Shell variables every case script starts with; $T is the cases' own scratch directory. */
export function netVars(t: NetTarget): string {
  return [
    `HTTP='${t.http}'`,
    `HTTPS='${t.https}'`,
    `WRONG_NAME='${t.wrongName}'`,
    // The CA that signed the server's certificate, and one that did not.
    `CA=${NET_DIR}/ca.crt`,
    `OTHER_CA=${NET_DIR}/other/ca.crt`,
    `T=${NET_DIR}/tmp`,
    'mkdir -p "$T"',
    '',
  ].join('\n');
}

/**
 * Prepares the box, which must have http-fixture.sh at NET_DIR and, for an
 * outside server, its CA at NET_DIR/ca.crt: a second CA that signed nothing
 * the servers use and, for the in-box servers, httpd on port 18080 and
 * tlsproxy on 18443 in front of it, with a fresh CA for box.test (wrong.test
 * is the same address, not in the certificate). `git`: whether the server
 * gets a repository (git must be set up in the box).
 */
export function netSetup(t: NetTarget, opts: { git: boolean }): string {
  const other = `mkdir -p ${NET_DIR}/other && tlsproxy ca ${NET_DIR}/other box.test\n`;
  if (!t.local) return other;
  return `${other}
mkdir -p ${NET_DIR}/ca ${NET_DIR}/www
grep -q ' box.test' /etc/hosts 2>/dev/null || echo '127.0.0.1 box.test wrong.test' >> /etc/hosts
WWW=${NET_DIR}/www FIXTURE_GIT=${opts.git ? 'yes' : 'no'} sh ${NET_DIR}/http-fixture.sh
tlsproxy ca ${NET_DIR}/ca box.test
cp ${NET_DIR}/ca/ca.crt ${NET_DIR}/ca.crt
httpd -f -p 18080 -h ${NET_DIR}/www </dev/null >/dev/null 2>&1 &
echo $! > ${NET_DIR}/httpd.pid
# httpd first: tlsproxy hands plain-HTTP connections to it, and the demo page asks for a preview of a
# port the moment it listens (a preview of 18443 before httpd answers is a 502 in the browser's console).
i=0
until curl -s -o /dev/null ${t.http}/; do
  i=$((i + 1)); [ $i -lt 100 ] || { echo 'httpd does not answer'; exit 1; }
  sleep 0.1
done
tlsproxy serve ${NET_DIR}/ca 18443 127.0.0.1:18080 </dev/null >${NET_DIR}/tlsproxy.log 2>&1 &
echo $! > ${NET_DIR}/tlsproxy.pid
i=0
until curl -s -o /dev/null --cacert ${NET_DIR}/ca.crt ${t.https}/; do
  i=$((i + 1)); [ $i -lt 100 ] || { cat ${NET_DIR}/tlsproxy.log; exit 1; }
  sleep 0.1
done
`;
}

/** Stops the in-box servers, so that no listening port is left behind. */
export const NET_TEARDOWN = `for f in ${NET_DIR}/*.pid; do [ ! -e "$f" ] || kill "$(cat "$f")" 2>/dev/null || true; rm -f "$f"; done`;

export interface NetCase {
  name: string;
  script: string;
  expected: string;
  /** Why the browser runs this representative case (with docs/testing.md record where applicable). */
  browser?: string;
  /** Why 40-outbound.mjs runs this representative case over a Wisp gateway. */
  browserOutbound?: string;
}

const lines = (...l: string[]): string => [...l, ''].join('\n');

/** curl's checks, and one of BusyBox's wget. Every script runs with `set -e` after netVars(). */
export const CURL_CASES: NetCase[] = [
  {
    name: 'GET over HTTP: body, status, content type, ranges, gzip, errors',
    script: `
      curl -sS "$HTTP/hello.txt"
      curl -sS -o /dev/null -w '%{http_code} %{content_type} %{size_download}\\n' "$HTTP/hello.txt"
      curl -sS -I "$HTTP/hello.txt" | tr -d '\\r' | grep -i '^content-length:'
      curl -sS -r 6-9 "$HTTP/hello.txt"; echo
      curl -sS --compressed -D $T/h "$HTTP/hello.txt"; tr -d '\\r' < $T/h | grep -i '^content-encoding:'
      curl -sS -o /dev/null -w '%{http_code}\\n' "$HTTP/missing.txt"
      curl -sSf -o /dev/null "$HTTP/missing.txt" 2>/dev/null || echo "fail=$?"
      curl -sS -o /dev/null "http://127.0.0.1:1/" 2>/dev/null || echo "refused=$?"
    `,
    expected: lines(
      'hello from the box',
      '200 text/plain 19',
      'Content-Length: 19',
      'from',
      'hello from the box',
      'Content-Encoding: gzip',
      '404',
      'fail=22',
      'refused=7',
    ),
  },
  {
    name: 'request and response headers, cookies',
    script: `
      curl -sS -H 'X-Test: hello there' -A 'box-agent/1.0' -b 'flavour=plain' "$HTTP/cgi-bin/echo?a=1" |
        grep -E '^(method|query|x-test|agent|cookie)='
      curl -sS -D - -o /dev/null "$HTTP/cgi-bin/echo" | tr -d '\\r' | grep -E '^(HTTP/|X-Box:|Set-Cookie:)'
      curl -sS -c $T/jar -o /dev/null "$HTTP/cgi-bin/echo"
      curl -sS -b $T/jar "$HTTP/cgi-bin/echo" | grep '^cookie='
    `,
    expected: lines(
      'method=GET',
      'query=a=1',
      'x-test=hello there',
      'agent=box-agent/1.0',
      'cookie=flavour=plain',
      'HTTP/1.1 200 OK',
      'X-Box: cgi',
      'Set-Cookie: visit=1; Path=/',
      'cookie=visit=1',
    ),
  },
  {
    name: 'POST: form data, JSON, multipart',
    script: `
      curl -sS -d 'a=1&b=two words' "$HTTP/cgi-bin/echo" | grep -E '^(method|type|length|body)='
      curl -sS --json '{"k":[1,2]}' "$HTTP/cgi-bin/echo" | grep -E '^(type|body)='
      echo 'file content' > $T/part.txt
      curl -sS -F 'name=box' -F "file=@$T/part.txt" "$HTTP/cgi-bin/echo" | tr -d '\\r' > $T/mp
      grep -o '^type=multipart/form-data' $T/mp
      grep -c '^Content-Disposition: form-data' $T/mp
      grep -E '^(box|file content)$' $T/mp
    `,
    expected: lines(
      'method=POST',
      'type=application/x-www-form-urlencoded',
      'length=15',
      'body=a=1&b=two words',
      'type=application/json',
      'body={"k":[1,2]}',
      'type=multipart/form-data',
      '2',
      'box',
      'file content',
    ),
  },
  {
    name: 'redirects: follow, count, limit, POST becomes GET, HTTP to HTTPS',
    script: `
      curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\\n' "$HTTP/cgi-bin/redirect?/hello.txt" | sed "s|$HTTP|HTTP|"
      curl -sSL -w '%{num_redirects} %{url_effective}\\n' "$HTTP/cgi-bin/redirect?/cgi-bin/redirect" | sed "s|$HTTP|HTTP|"
      curl -sSL --max-redirs 0 -o /dev/null "$HTTP/cgi-bin/redirect" 2>/dev/null || echo "limit=$?"
      curl -sSL -d x=1 "$HTTP/cgi-bin/redirect?/cgi-bin/echo" | grep '^method='
      curl -sSL --cacert "$CA" -w '%{scheme}\\n' "$HTTP/cgi-bin/redirect?$HTTPS/hello.txt"
    `,
    expected: lines(
      '302 HTTP/hello.txt',
      'hello from the box',
      '2 HTTP/hello.txt',
      'limit=47',
      'method=GET',
      'hello from the box',
      'https',
    ),
  },
  {
    name: 'download and upload of 16 MiB over HTTP',
    script: `
      curl -sS -o $T/big.bin "$HTTP/big.bin"
      wc -c < $T/big.bin | tr -d ' '
      sum=$(sha256sum $T/big.bin | cut -d' ' -f1)
      test "$sum" = "$(curl -sS "$HTTP/big.bin.sha256")" && echo download-ok
      sent=$(curl -sS --data-binary @$T/big.bin -H 'Content-Type: application/octet-stream' "$HTTP/cgi-bin/sum")
      test "$sent" = "16777216 $sum" && echo upload-ok
    `,
    expected: lines('16777216', 'download-ok', 'upload-ok'),
  },
  {
    name: 'HTTPS with certificate verification: GET, headers, POST, redirect, download and upload',
    browserOutbound: 'Wisp WebSocket outbound TLS and 16 MiB download/upload through browser workers (docs/testing.md: WebKit 40-http 16 MiB / recvfrom)',
    script: `
      curl -sS --cacert "$CA" "$HTTPS/hello.txt"
      curl -sS --cacert "$CA" -o /dev/null -w '%{http_code} %{ssl_verify_result} %{scheme}\\n' "$HTTPS/hello.txt"
      curl -sS --cacert "$CA" -H 'X-Test: secret' -d 'over=tls' "$HTTPS/cgi-bin/echo" | grep -E '^(method|x-test|body)='
      curl -sSL --cacert "$CA" -w '%{num_redirects}\\n' "$HTTPS/cgi-bin/redirect?/hello.txt"
      curl -sS --cacert "$CA" -o $T/bigs.bin "$HTTPS/big.bin"
      sum=$(sha256sum $T/bigs.bin | cut -d' ' -f1)
      test "$sum" = "$(curl -sS --cacert "$CA" "$HTTPS/big.bin.sha256")" && echo download-ok
      sent=$(curl -sS --cacert "$CA" --data-binary @$T/bigs.bin "$HTTPS/cgi-bin/sum")
      test "$sent" = "16777216 $sum" && echo upload-ok
    `,
    expected: lines(
      'hello from the box',
      '200 0 https',
      'method=POST',
      'x-test=secret',
      'body=over=tls',
      'hello from the box',
      '1',
      'download-ok',
      'upload-ok',
    ),
  },
  {
    name: 'HTTPS verification fails with the wrong CA and the wrong name; the CA bundle; TLS 1.2 and 1.3',
    browser: 'In-box tlsproxy TLS 1.2/1.3 and CA verification in browser workers (docs/testing.md: WebKit 40-http)',
    script: `
      curl -sS --cacert "$OTHER_CA" "$HTTPS/hello.txt" 2>$T/err || echo "wrong-ca=$?"
      grep -o 'not correctly signed by the trusted CA' $T/err
      curl -sS --cacert "$CA" "$WRONG_NAME/hello.txt" 2>$T/err || echo "wrong-name=$?"
      grep -o 'does not match' $T/err
      # The Mozilla bundle in /etc/ssl/certs does not have the test CA ...
      curl -sS "$HTTPS/hello.txt" 2>/dev/null || echo "default-bundle=$?"
      # ... a bundle with it added has (CURL_CA_BUNDLE names one for curl).
      cat /etc/ssl/certs/ca-certificates.crt "$CA" > $T/bundle.crt
      CURL_CA_BUNDLE=$T/bundle.crt curl -sS "$HTTPS/hello.txt"
      curl -sSk "$WRONG_NAME/hello.txt"
      curl -sS --cacert "$CA" --tls-max 1.2 -o /dev/null -w 'tls1.2 %{http_code}\\n' "$HTTPS/hello.txt"
      curl -sS --cacert "$CA" --tlsv1.3 -o /dev/null -w 'tls1.3 %{http_code}\\n' "$HTTPS/hello.txt"
    `,
    expected: lines(
      'wrong-ca=60',
      'not correctly signed by the trusted CA',
      'wrong-name=60',
      'does not match',
      'default-bundle=60',
      'hello from the box',
      'hello from the box',
      'tls1.2 200',
      'tls1.3 200',
    ),
  },
  {
    // Its own TLS client (TLS 1.2), in a forked child between wget and the socket. It does not
    // verify certificates, and says so.
    name: 'BusyBox wget over HTTPS: GET and a 16 MiB download',
    script: `
      wget -q -O - "$HTTPS/hello.txt" 2>$T/wget.err
      cat $T/wget.err
      wget -q -O $T/bigw.bin "$HTTPS/big.bin" 2>/dev/null
      test "$(sha256sum $T/bigw.bin | cut -d' ' -f1)" = "$(curl -sS --cacert "$CA" "$HTTPS/big.bin.sha256")" && echo download-ok
    `,
    expected: lines('hello from the box', 'wget: note: TLS certificate validation not implemented', 'download-ok'),
  },
];

/**
 * What a box needs for git over HTTP on top of git-cases.ts' GIT_LAYOUT (see
 * tools/toolchain/build-git.sh): git-remote-http under its other names in
 * the exec path. CA certificates come from /etc/ssl/certs/ca-certificates.crt,
 * libcurl's default.
 */
export const GIT_HTTP_LAYOUT = `
for c in remote-http remote-https remote-ftp remote-ftps http-fetch http-push http-backend; do
  ln -sf /usr/bin/git-remote-http /usr/libexec/git-core/git-$c
done
`;

/**
 * git over HTTP and HTTPS, in this order (later cases fetch what earlier ones
 * pushed). What earlier runs pushed to the server does not matter.
 */
export const GIT_HTTP_CASES: NetCase[] = [
  {
    name: 'clone over http:// (smart, through git http-backend, and dumb)',
    script: `
      cd "$T" && rm -rf hs hs2 hd
      git clone -q "$HTTP/cgi-bin/git/repo.git" hs
      git -C hs log --format=%s | tail -1
      cat hs/README
      git -C hs remote get-url origin | sed "s|$HTTP|HTTP|"
      git clone -q "$HTTP/cgi-bin/git/repo.git" hs2
      git clone -q "$HTTP/git/repo.git" hd
      git -C hd log --format=%s | tail -1
      git ls-remote "$HTTP/cgi-bin/git/repo.git" | sed 's/^[0-9a-f]*\t//'
    `,
    expected: lines('initial', 'served over HTTP', 'HTTP/cgi-bin/git/repo.git', 'initial', 'HEAD', 'refs/heads/main'),
  },
  {
    name: 'push and fetch over http://',
    script: `
      cd $T/hs
      echo "$$" > pushed.txt; git add pushed.txt; git commit -q -m 'pushed from a box'
      git push -q origin main
      test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$(git rev-parse HEAD)" && echo pushed
      git -C $T/hs2 fetch -q
      test "$(git -C $T/hs2 rev-parse origin/main)" = "$(git rev-parse HEAD)" && echo fetched
      git -C $T/hs2 merge -q --ff-only origin/main
      git -C $T/hs2 log -1 --format=%s
      # The dumb protocol sees the push too (the server's post-update hook).
      git -C $T/hd pull -q --ff-only
      test "$(git -C $T/hd rev-parse HEAD)" = "$(git rev-parse HEAD)" && echo fetched-dumb
    `,
    expected: lines('pushed', 'fetched', 'pushed from a box', 'fetched-dumb'),
  },
  {
    name: 'clone, push and fetch over https:// with certificate verification',
    browserOutbound: 'git-remote-http HTTPS clone/push/fetch through browser Wisp WebSocket gateway',
    script: `
      cd "$T" && rm -rf ss sd sx
      git -c http.sslCAInfo="$CA" clone -q "$HTTPS/cgi-bin/git/repo.git" ss
      git -C ss log --format=%s | tail -1
      git -C ss config http.sslCAInfo "$CA"
      echo "$$" > ss/tls.txt; git -C ss add tls.txt; git -C ss commit -q -m 'over TLS'
      git -C ss push -q origin main && echo pushed
      GIT_SSL_CAINFO="$CA" git clone -q "$HTTPS/git/repo.git" sd
      test "$(git -C sd rev-parse HEAD)" = "$(git -C ss rev-parse HEAD)" && echo dumb-clone
      git -C $T/hs fetch -q
      test "$(git -C $T/hs rev-parse origin/main)" = "$(git -C ss rev-parse HEAD)" && echo fetched
      git -c http.sslCAInfo="$OTHER_CA" clone -q "$HTTPS/cgi-bin/git/repo.git" sx 2>$T/err || echo "wrong-ca=$?"
      grep -o 'not correctly signed by the trusted CA' $T/err
      git -c http.sslCAInfo="$CA" clone -q "$WRONG_NAME/cgi-bin/git/repo.git" sx 2>$T/err || echo "wrong-name=$?"
      grep -o 'does not match' $T/err
      test ! -e sx && echo nothing-cloned
    `,
    expected: lines(
      'initial',
      'pushed',
      'dumb-clone',
      'fetched',
      'wrong-ca=128',
      'not correctly signed by the trusted CA',
      'wrong-name=128',
      'does not match',
      'nothing-cloned',
    ),
  },
  {
    name: 'https:// with the CA bundle at /etc/ssl/certs/ca-certificates.crt',
    browser: 'git-remote-http HTTPS with image CA bundle in browser workers',
    script: `
      cd "$T" && rm -rf sb
      bundle=/etc/ssl/certs/ca-certificates.crt
      git clone -q "$HTTPS/cgi-bin/git/repo.git" sb 2>/dev/null || echo "unknown-ca=$?"
      cp $bundle $T/bundle.orig
      cat "$CA" >> $bundle
      if git clone -q "$HTTPS/cgi-bin/git/repo.git" sb; then status=0; else status=$?; fi
      cp $T/bundle.orig $bundle
      test $status = 0 && git -C sb log --format=%s | tail -1
    `,
    expected: lines('unknown-ca=128', 'initial'),
  },
];
