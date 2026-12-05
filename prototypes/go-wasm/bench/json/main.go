package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"math/rand/v2"
)

type Item struct {
	ID     int               `json:"id"`
	Name   string            `json:"name"`
	Active bool              `json:"active"`
	Score  float64           `json:"score"`
	Tags   []string          `json:"tags"`
	Meta   map[string]string `json:"meta"`
}

type Payload struct {
	Version int    `json:"version"`
	Items   []Item `json:"items"`
}

func main() {
	n := flag.Int("n", 310000, "number of items (~50 MB JSON)")
	rounds := flag.Int("rounds", 2, "number of marshal+unmarshal rounds")
	flag.Parse()

	rng := rand.New(rand.NewPCG(123, 456))
	tagPool := []string{"alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta", "omega"}
	items := make([]Item, *n)
	for i := range items {
		items[i] = Item{
			ID:     i,
			Name:   fmt.Sprintf("item-%07d-%04x", i, rng.Uint32()&0xffff),
			Active: i%3 != 0,
			Score:  float64(rng.IntN(100000)) / 100.0,
			Tags:   []string{tagPool[i%len(tagPool)], tagPool[(i*7)%len(tagPool)], tagPool[(i*13)%len(tagPool)]},
			Meta: map[string]string{
				"region": tagPool[(i*3)%len(tagPool)],
				"owner":  fmt.Sprintf("u%d", i%1000),
				"hash":   fmt.Sprintf("%08x", rng.Uint32()),
			},
		}
	}
	payload := Payload{Version: 1, Items: items}

	var lastLen int
	var lastDecoded int
	var scoreSum float64
	for r := 0; r < *rounds; r++ {
		payload.Version = r + 1
		raw, err := json.Marshal(&payload)
		if err != nil {
			panic(err)
		}
		var decoded Payload
		if err := json.Unmarshal(raw, &decoded); err != nil {
			panic(err)
		}
		lastLen = len(raw)
		lastDecoded = len(decoded.Items)
		for i := 0; i < len(decoded.Items); i += 1000 {
			scoreSum += decoded.Items[i].Score
		}
	}
	fmt.Printf("json(items=%d, rounds=%d) bytes=%d decoded=%d sampleScore=%.2f\n", *n, *rounds, lastLen, lastDecoded, scoreSum)
}
