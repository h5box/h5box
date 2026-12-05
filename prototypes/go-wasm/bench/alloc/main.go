package main

import (
	"flag"
	"fmt"
	"runtime"
)

type Node struct {
	val   int
	left  *Node
	right *Node
}

func buildTree(depth, seed int) *Node {
	if depth == 0 {
		return &Node{val: seed}
	}
	return &Node{
		val:   seed,
		left:  buildTree(depth-1, seed*2+1),
		right: buildTree(depth-1, seed*2+2),
	}
}

func sumTree(n *Node) int64 {
	if n == nil {
		return 0
	}
	return int64(n.val) + sumTree(n.left) + sumTree(n.right)
}

func main() {
	// Default: 10 trees of depth 18 (2^19 - 1 = 524,287 nodes each -> ~5.24M nodes per round), repeated rounds times.
	depth := flag.Int("depth", 18, "binary tree depth (nodes per tree = 2^(depth+1)-1)")
	trees := flag.Int("trees", 10, "trees per round (default ~5.24M nodes)")
	rounds := flag.Int("rounds", 3, "number of build/discard rounds")
	flag.Parse()

	var total int64
	nodesPerTree := (1 << (*depth + 1)) - 1
	for r := 0; r < *rounds; r++ {
		forest := make([]*Node, *trees)
		for t := 0; t < *trees; t++ {
			forest[t] = buildTree(*depth, r*100+t)
		}
		for t := 0; t < *trees; t++ {
			total += sumTree(forest[t])
			forest[t] = nil
		}
		runtime.GC()
	}
	fmt.Printf("alloc(rounds=%d, trees=%d, nodes_per_round=%d) sum=%d\n", *rounds, *trees, (*trees)*nodesPerTree, total)
}
