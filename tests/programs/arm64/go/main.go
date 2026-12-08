package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

type node struct {
	next *node
	val  [8]int
}

func nilDeref() (msg string) {
	defer func() { msg = fmt.Sprint(recover()) }()
	var p *node
	return fmt.Sprint(p.val[3])
}

func main() {
	fmt.Println("hello from go", runtime.GOARCH, len(os.Args))
	// Goroutines and channels.
	ch := make(chan int)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			s := 0
			for j := 0; j <= i*1000; j++ {
				s += j
			}
			ch <- s
		}(i)
	}
	go func() { wg.Wait(); close(ch) }()
	var sums []int
	for s := range ch {
		sums = append(sums, s)
	}
	sort.Ints(sums)
	fmt.Println("sums", sums)
	// Garbage: lists that become unreachable.
	var keep *node
	for round := 0; round < 200; round++ {
		var head *node
		for i := 0; i < 2000; i++ {
			head = &node{next: head}
			head.val[0] = i
		}
		if round%50 == 0 {
			keep = head
		}
	}
	n := 0
	for p := keep; p != nil; p = p.next {
		n++
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	fmt.Println("list", n, "gc", ms.NumGC > 0)
	// Maps, strings, hashing.
	m := map[string]int{}
	for i := 0; i < 1000; i++ {
		m[fmt.Sprintf("k%d", i%97)] += i
	}
	fmt.Println("map", len(m), m["k5"])
	fmt.Printf("sha256 %x\n", sha256.Sum256([]byte(strings.Repeat("h5box", 1000))))
	// Timers.
	t0 := time.Now()
	time.Sleep(20 * time.Millisecond)
	fmt.Println("slept", time.Since(t0) >= 20*time.Millisecond)
	// A nil pointer is a panic that can be recovered (SIGSEGV with its address).
	fmt.Println("recovered:", nilDeref())
	// Files.
	if err := os.WriteFile("/tmp/go-test.txt", []byte("written by go\n"), 0o644); err != nil {
		fmt.Println("write:", err)
	}
	b, err := os.ReadFile("/tmp/go-test.txt")
	fmt.Printf("read %q %v\n", b, err)
	fmt.Println("env", os.Getenv("GO_TEST"))
}
