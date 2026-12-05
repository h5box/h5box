package main

import (
	"flag"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

func report(name string, err error, detail string) {
	if err != nil {
		fmt.Printf("CAP %-22s ERR: %v\n", name, err)
	} else {
		fmt.Printf("CAP %-22s OK: %s\n", name, detail)
	}
}

func main() {
	dialAddr := flag.String("dial", "127.0.0.1:80", "tcp address for net.Dial")
	tmpDir := flag.String("tmpdir", ".", "directory for symlink/chmod tests")
	sigWait := flag.Duration("sigwait", 5*time.Second, "duration to wait for SIGINT")
	flag.Parse()

	// 1. net.Dial("tcp", ...)
	{
		conn, err := net.DialTimeout("tcp", *dialAddr, 2*time.Second)
		if err == nil {
			addr := conn.RemoteAddr().String()
			conn.Close()
			report("net.Dial(tcp)", nil, addr)
		} else {
			report("net.Dial(tcp)", err, "")
		}
	}

	// 2. net.Listen
	{
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err == nil {
			addr := ln.Addr().String()
			ln.Close()
			report("net.Listen(tcp)", nil, addr)
		} else {
			report("net.Listen(tcp)", err, "")
		}
	}

	// 3. net.LookupHost
	{
		addrs, err := net.LookupHost("localhost")
		report("net.LookupHost", err, fmt.Sprintf("%v", addrs))
	}

	// 4. os/exec /bin/true
	{
		err := exec.Command("/bin/true").Run()
		report("os/exec(/bin/true)", err, "exit=0")
	}

	// 5. os.Getpid
	{
		report("os.Getpid", nil, fmt.Sprintf("pid=%d", os.Getpid()))
	}

	// 6. os.Hostname
	{
		h, err := os.Hostname()
		report("os.Hostname", err, fmt.Sprintf("len=%d nonEmpty=%v", len(h), len(h) > 0))
	}

	// 7. os.Pipe
	{
		r, w, err := os.Pipe()
		if err != nil {
			report("os.Pipe", err, "")
		} else {
			_, werr := w.Write([]byte("ping"))
			w.Close()
			buf := make([]byte, 16)
			n, rerr := r.Read(buf)
			r.Close()
			if werr != nil {
				report("os.Pipe", werr, "")
			} else if rerr != nil {
				report("os.Pipe", rerr, "")
			} else {
				report("os.Pipe", nil, fmt.Sprintf("read=%q", string(buf[:n])))
			}
		}
	}

	// 8. os.Symlink & os.Readlink
	{
		target := filepath.Join(*tmpDir, "caps-target.txt")
		link := filepath.Join(*tmpDir, "caps-link.txt")
		_ = os.Remove(link)
		_ = os.Remove(target)
		if err := os.WriteFile(target, []byte("ok\n"), 0o644); err != nil {
			report("os.Symlink/Readlink", err, "")
		} else if err := os.Symlink("caps-target.txt", link); err != nil {
			report("os.Symlink", err, "")
		} else {
			got, rerr := os.Readlink(link)
			report("os.Symlink/Readlink", rerr, fmt.Sprintf("target=%q", got))
			_ = os.Remove(link)
		}
		// 9. os.Chmod
		if err := os.Chmod(target, 0o755); err != nil {
			report("os.Chmod", err, "")
		} else {
			st, serr := os.Stat(target)
			if serr != nil {
				report("os.Chmod", serr, "")
			} else {
				report("os.Chmod", nil, fmt.Sprintf("mode=%#o", st.Mode().Perm()))
			}
		}
		_ = os.Remove(target)
	}

	// 10. time.Sleep(10ms)
	{
		t0 := time.Now()
		time.Sleep(10 * time.Millisecond)
		elapsed := time.Since(t0)
		report("time.Sleep(10ms)", nil, fmt.Sprintf("actual=%.2fms", float64(elapsed.Microseconds())/1000.0))
	}

	// 11. signal.Notify(SIGINT) wait 5s
	{
		ch := make(chan os.Signal, 1)
		signal.Notify(ch, syscall.SIGINT)
		fmt.Println("CAPS_READY_FOR_SIGINT")
		t0 := time.Now()
		select {
		case sig := <-ch:
			report("signal.Notify(SIGINT)", nil, fmt.Sprintf("received=%v after=%.1fms", sig, float64(time.Since(t0).Microseconds())/1000.0))
		case <-time.After(*sigWait):
			report("signal.Notify(SIGINT)", fmt.Errorf("timeout after %v without receiving SIGINT", *sigWait), "")
		}
		signal.Stop(ch)
	}

	// 12. Env & Args
	{
		report("env+args", nil, fmt.Sprintf("env=%q argc=%d tail=%v", os.Getenv("CAPS_TEST_ENV"), len(os.Args), flag.Args()))
	}

	// 13. os.Exit(7)
	fmt.Println("CAP os.Exit(7)             exiting with code 7")
	os.Exit(7)
}
