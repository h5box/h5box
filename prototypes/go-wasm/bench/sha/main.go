package main

import (
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
)

func main() {
	mb := flag.Int("mb", 512, "megabytes to hash with sha256")
	flag.Parse()

	const chunkSize = 1 << 20
	buf := make([]byte, chunkSize)
	var x uint64 = 0x9e3779b97f4a7c15
	for i := range buf {
		x ^= x << 13
		x ^= x >> 7
		x ^= x << 17
		buf[i] = byte(x)
	}

	h := sha256.New()
	for i := 0; i < *mb; i++ {
		buf[0] = byte(i)
		buf[1] = byte(i >> 8)
		h.Write(buf)
	}
	fmt.Printf("sha256(%d MiB)=%s\n", *mb, hex.EncodeToString(h.Sum(nil)))
}
