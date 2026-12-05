package main

import (
	"flag"
	"fmt"
	"math/rand/v2"
	"slices"
)

func main() {
	n := flag.Int("n", 20000000, "number of random ints to sort")
	flag.Parse()

	rng := rand.New(rand.NewPCG(42, 1337))
	a := make([]int, *n)
	for i := range a {
		a[i] = int(rng.Uint64() >> 1)
	}
	slices.Sort(a)
	fmt.Printf("sort(%d) first=%d mid=%d last=%d\n", *n, a[0], a[*n/2], a[*n-1])
}
