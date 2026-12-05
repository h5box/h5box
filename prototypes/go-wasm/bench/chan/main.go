package main

import (
	"flag"
	"fmt"
	"sync"
	"time"
)

func main() {
	pings := flag.Int("pings", 5000000, "number of unbuffered channel round-trips")
	fanout := flag.Int("fanout", 10000, "number of goroutines in fan-out/fan-in phase")
	fanRounds := flag.Int("fanrounds", 20, "number of fan-out/fan-in rounds")
	flag.Parse()

	// Phase 1: two goroutines ping-ponging over an unbuffered channel.
	t0 := time.Now()
	ch := make(chan int)
	done := make(chan int64)
	go func() {
		var acc int64
		for i := 0; i < *pings; i++ {
			v := <-ch
			acc += int64(v)
			ch <- v + 1
		}
		done <- acc
	}()
	var mainAcc int64
	for i := 0; i < *pings; i++ {
		ch <- i
		mainAcc += int64(<-ch)
	}
	workerAcc := <-done
	pingDur := time.Since(t0)

	// Phase 2: fan-out N goroutines and collect their results.
	t1 := time.Now()
	var fanSum int64
	for r := 0; r < *fanRounds; r++ {
		res := make(chan int, *fanout)
		var wg sync.WaitGroup
		wg.Add(*fanout)
		for i := 0; i < *fanout; i++ {
			go func(id int) {
				defer wg.Done()
				res <- id*3 + r
			}(i)
		}
		wg.Wait()
		close(res)
		for v := range res {
			fanSum += int64(v)
		}
	}
	fanDur := time.Since(t1)

	fmt.Printf("chan(pings=%d, fanout=%dx%d) ping_ms=%.1f fan_ms=%.1f sum=%d\n",
		*pings, *fanout, *fanRounds,
		float64(pingDur.Microseconds())/1000.0,
		float64(fanDur.Microseconds())/1000.0,
		mainAcc+workerAcc+fanSum)
}
