package main

import (
	"bytes"
	"compress/gzip"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
)

var words = []string{
	"function", "const", "return", "interface", "export", "import", "async", "await",
	"promise", "buffer", "memory", "kernel", "process", "thread", "socket", "stream",
	"module", "object", "string", "number", "boolean", "bigint", "symbol", "record",
	"default", "switch", "typeof", "delete", "throw", "catch", "finally", "package",
}

func main() {
	mb := flag.Int("mb", 128, "megabytes of pseudo-random text to compress and decompress")
	flag.Parse()

	// Build a 1 MiB realistic pseudo-random text block.
	const blockSize = 1 << 20
	rng := rand.New(rand.NewPCG(7, 99))
	var block bytes.Buffer
	block.Grow(blockSize + 128)
	for block.Len() < blockSize {
		w := words[rng.IntN(len(words))]
		block.WriteString(w)
		if rng.IntN(8) == 0 {
			fmt.Fprintf(&block, "_%d\n", rng.IntN(10000))
		} else {
			block.WriteByte(' ')
		}
	}
	src := block.Bytes()[:blockSize]

	// Compress in 8 MiB streams to keep memory bounded while exercising full gzip compress+decompress of *mb MiB.
	const streamBlocks = 8
	var totalCompressed int64
	var totalDecompressed int64
	var checksum uint64

	var comp bytes.Buffer
	readBuf := make([]byte, 32*1024)

	remaining := *mb
	idx := 0
	for remaining > 0 {
		blocks := streamBlocks
		if remaining < blocks {
			blocks = remaining
		}
		comp.Reset()
		gw := gzip.NewWriter(&comp)
		for i := 0; i < blocks; i++ {
			// Slightly vary first line so each block is distinct.
			src[0] = byte('a' + ((idx + i) % 26))
			if _, err := gw.Write(src); err != nil {
				panic(err)
			}
		}
		if err := gw.Close(); err != nil {
			panic(err)
		}
		totalCompressed += int64(comp.Len())

		gr, err := gzip.NewReader(bytes.NewReader(comp.Bytes()))
		if err != nil {
			panic(err)
		}
		for {
			n, rerr := gr.Read(readBuf)
			if n > 0 {
				totalDecompressed += int64(n)
				checksum += uint64(readBuf[0]) + uint64(readBuf[n-1])
			}
			if rerr == io.EOF {
				break
			}
			if rerr != nil {
				panic(rerr)
			}
		}
		if err := gr.Close(); err != nil {
			panic(err)
		}
		remaining -= blocks
		idx += blocks
	}
	fmt.Printf("flate(%d MiB) compressed=%d decompressed=%d sum=%d\n", *mb, totalCompressed, totalDecompressed, checksum)
}
