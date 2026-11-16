#!/bin/sh
# The document root that the HTTP cases (http-cases.ts) expect, for BusyBox
# httpd or any other server that runs CGI scripts from /cgi-bin/:
#
#   WWW=/srv/www sh http-fixture.sh
#
# Static files, three CGI scripts and, if git is installed (and FIXTURE_GIT
# is not "no"), a repository that git serves over smart HTTP
# (/cgi-bin/git/repo.git, through git http-backend) and over the dumb
# protocol (/git/repo.git). The tests run it in the box; to test against a
# server outside the box, run it there.
set -e
WWW=${WWW:-/srv/www}
mkdir -p "$WWW/cgi-bin"
printf '<!doctype html>\n<title>h5box test server</title>\n<p>The HTTP test server of h5box.\n' > "$WWW/index.html"
echo 'hello from the box' > "$WWW/hello.txt"
# BusyBox httpd sends hello.txt.gz to clients that accept gzip (curl --compressed).
gzip -c "$WWW/hello.txt" > "$WWW/hello.txt.gz"
head -c 16777216 /dev/urandom > "$WWW/big.bin"
sha256sum "$WWW/big.bin" | cut -d' ' -f1 > "$WWW/big.bin.sha256"

# What the request looked like.
cat > "$WWW/cgi-bin/echo" <<'EOF'
#!/bin/sh
printf 'Content-Type: text/plain\r\nX-Box: cgi\r\nSet-Cookie: visit=1; Path=/\r\n\r\n'
echo "method=$REQUEST_METHOD"
echo "query=$QUERY_STRING"
echo "type=$CONTENT_TYPE"
echo "length=$CONTENT_LENGTH"
echo "x-test=$HTTP_X_TEST"
echo "agent=$HTTP_USER_AGENT"
echo "cookie=$HTTP_COOKIE"
if [ -n "$CONTENT_LENGTH" ]; then printf 'body='; head -c "$CONTENT_LENGTH"; echo; fi
EOF
# Size and SHA-256 of the request body.
cat > "$WWW/cgi-bin/sum" <<'EOF'
#!/bin/sh
printf 'Content-Type: text/plain\r\n\r\n'
f=$(mktemp)
head -c "${CONTENT_LENGTH:-0}" > "$f"
echo "$(wc -c < "$f" | tr -d ' ') $(sha256sum "$f" | cut -d' ' -f1)"
rm -f "$f"
EOF
# A redirect to the query string (default: /hello.txt).
cat > "$WWW/cgi-bin/redirect" <<'EOF'
#!/bin/sh
printf 'Status: 302 Found\r\nLocation: %s\r\n\r\n' "${QUERY_STRING:-/hello.txt}"
EOF
chmod +x "$WWW/cgi-bin/echo" "$WWW/cgi-bin/sum" "$WWW/cgi-bin/redirect"

if [ "${FIXTURE_GIT:-yes}" = yes ] && command -v git >/dev/null; then
  rm -rf "$WWW/git"
  mkdir -p "$WWW/git"
  git init -q --bare --initial-branch=main "$WWW/git/repo.git"
  # Pushes over smart HTTP need no authentication here; the hook keeps the
  # files of the dumb protocol up to date.
  git -C "$WWW/git/repo.git" config http.receivepack true
  mkdir -p "$WWW/git/repo.git/hooks"
  printf '#!/bin/sh\nexec git update-server-info\n' > "$WWW/git/repo.git/hooks/post-update"
  chmod +x "$WWW/git/repo.git/hooks/post-update"
  seed=$(mktemp -d)
  git init -q --initial-branch=main "$seed"
  echo 'served over HTTP' > "$seed/README"
  git -C "$seed" add README
  git -C "$seed" -c user.name=Server -c user.email=server@h5box.invalid commit -q -m initial
  git -C "$seed" push -q "$WWW/git/repo.git" main
  rm -rf "$seed"
  cat > "$WWW/cgi-bin/git" <<EOF
#!/bin/sh
export GIT_PROJECT_ROOT='$WWW/git' GIT_HTTP_EXPORT_ALL=1
exec git http-backend
EOF
  chmod +x "$WWW/cgi-bin/git"
fi
