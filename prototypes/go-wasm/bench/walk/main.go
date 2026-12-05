package main

import (
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

func main() {
	dir := flag.String("dir", ".", "directory tree to walk and read")
	rounds := flag.Int("rounds", 1, "number of full walks")
	flag.Parse()

	buf := make([]byte, 32*1024)
	var totalFiles int64
	var totalBytes int64
	var byteSum uint64

	for r := 0; r < *rounds; r++ {
		err := filepath.WalkDir(*dir, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !d.Type().IsRegular() {
				return nil
			}
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			for {
				n, rerr := f.Read(buf)
				if n > 0 {
					totalBytes += int64(n)
					for _, b := range buf[:n] {
						byteSum += uint64(b)
					}
				}
				if rerr == io.EOF {
					break
				}
				if rerr != nil {
					f.Close()
					return rerr
				}
			}
			f.Close()
			totalFiles++
			return nil
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "walk error: %v\n", err)
			os.Exit(1)
		}
	}
	fmt.Printf("walk(dir=%s, rounds=%d) files=%d bytes=%d sum=%d\n", *dir, *rounds, totalFiles, totalBytes, byteSum)
}
