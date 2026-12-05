package main

import (
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"runtime"
	"sync"
)

func main() {
	mb := flag.Int("mb", 512, "total megabytes to hash across GOMAXPROCS goroutines")
	workersFlag := flag.Int("workers", 0, "number of worker goroutines (default: GOMAXPROCS)")
	flag.Parse()

	workers := *workersFlag
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
	}
	if workers < 1 {
		workers = 1
	}

	const chunkSize = 1 << 20
	base := make([]byte, chunkSize)
	var x uint64 = 0x9e3779b97f4a7c15
	for i := range base {
		x ^= x << 13
		x ^= x >> 7
		x ^= x << 17
		base[i] = byte(x)
	}

	digests := make([][32]byte, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		start := (*mb * w) / workers
		end := (*mb * (w + 1)) / workers
		go func(id, s, e int) {
			defer wg.Done()
			buf := make([]byte, chunkSize)
			copy(buf, base)
			h := sha256.New()
			for i := s; i < e; i++ {
				buf[0] = byte(i)
				buf[1] = byte(i >> 8)
				h.Write(buf)
			}
			var sum [32]byte
			h.Sum(sum[:0])
			digests[id] = sum
		}(w, start, end)
	}
	wg.Wait()

	final := sha256.New()
	for i := range digests {
		final.Write(digests[i][:])
	}
	fmt.Printf("par(mb=%d, workers=%d, gomaxprocs=%d)=%s\n", *mb, workers, runtime.GOMAXPROCS(0), hex.EncodeToString(final.Sum(nil)))
}
