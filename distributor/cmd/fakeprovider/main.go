// Command fakeprovider serves a folder of made films as a Usenet provider, for tests of the Distributor with the real
// AltMount. It stops on SIGINT or SIGTERM. Port 0 is a free port of its own choice: with -stats it says both its addresses
// on standard error once it listens on them.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"kaiju/distributor/internal/fakeprovider"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "fakeprovider: %v\n", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("fakeprovider", flag.ContinueOnError)
	fs.SetOutput(stderr)
	listen := fs.String("listen", "127.0.0.1:1199", "the provider's address, `host:port`")
	films := fs.String("films", "", "the `folder` of articles, each file named by its Message-ID")
	user := fs.String("user", "", "the login it wants; none when empty")
	pass := fs.String("pass", "", "the password it wants")
	faultsJSON := fs.String("faults", "", "what goes wrong: `JSON`, or a file of it")
	stats := fs.String("stats", "", "answer GET /stats with the counts as JSON on this `host:port`")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *films == "" {
		return errors.New("-films is needed")
	}
	faults, err := readFaults(*faultsJSON)
	if err != nil {
		return fmt.Errorf("-faults: %w", err)
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	srv, err := fakeprovider.Serve(ln, fakeprovider.Options{Username: *user, Password: *pass, ArticlesDir: *films})
	if err != nil {
		ln.Close()
		return err
	}
	defer srv.Close()
	for id, f := range faults {
		srv.SetFault(id, f)
	}

	if *stats == "" {
		<-ctx.Done()
		return nil
	}
	statsLn, err := net.Listen("tcp", *stats)
	if err != nil {
		return err
	}
	fmt.Fprintf(stderr, "listening on %s, stats on %s\n", ln.Addr(), statsLn.Addr())
	mux := http.NewServeMux()
	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(countsOf(srv.Stats()))
	})
	httpSrv := &http.Server{Handler: mux}
	defer httpSrv.Close()
	served := make(chan error, 1)
	go func() { served <- httpSrv.Serve(statsLn) }()
	select {
	case <-ctx.Done():
		return nil
	case err := <-served:
		return err
	}
}

// faultsFile is the JSON of -faults, by Message-ID.
type faultsFile struct {
	// PerArticleDelaySec answers these this late, every time.
	PerArticleDelaySec map[string]float64 `json:"per_article_delay_sec"`
	// DisconnectMidBody drops the connection after this many bytes of the body, the first time it is asked.
	DisconnectMidBody map[string]int `json:"disconnect_mid_body"`
	// DisconnectEveryBody does it every time.
	DisconnectEveryBody map[string]int `json:"disconnect_every_body"`
}

// readFaults takes the JSON itself or the name of a file of it. A fault it does not know is an error, so no test passes
// because what it asked for never happened.
func readFaults(arg string) (map[string]fakeprovider.Fault, error) {
	if arg == "" {
		return nil, nil
	}
	raw := []byte(arg)
	if !strings.HasPrefix(strings.TrimSpace(arg), "{") {
		var err error
		if raw, err = os.ReadFile(arg); err != nil {
			return nil, err
		}
	}
	var file faultsFile
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&file); err != nil {
		return nil, err
	}
	faults := map[string]fakeprovider.Fault{}
	for id, sec := range file.PerArticleDelaySec {
		if sec <= 0 {
			return nil, fmt.Errorf("per_article_delay_sec of %s must be over 0, got %g", id, sec)
		}
		faults[id] = fakeprovider.Fault{Delay: time.Duration(sec * float64(time.Second))}
	}
	for times, drops := range []map[string]int{1: file.DisconnectMidBody, 0: file.DisconnectEveryBody} {
		for id, size := range drops {
			if size <= 0 {
				return nil, fmt.Errorf("the disconnect of %s must be over 0, got %d", id, size)
			}
			if _, ok := faults[id]; ok {
				return nil, fmt.Errorf("%s has two faults", id)
			}
			faults[id] = fakeprovider.Fault{CloseMidBody: size, Times: times}
		}
	}
	return faults, nil
}

// counts is what GET /stats answers. Connections count from the moment they are opened, before any login.
type counts struct {
	LiveConnections  int            `json:"live_connections"`
	PeakConnections  int            `json:"peak_connections"`
	TotalConnections int            `json:"total_connections"`
	TotalStats       int            `json:"total_stats"`
	TotalBodies      int            `json:"total_bodies"`
	StatCounts       map[string]int `json:"stat_counts"` // by Message-ID
	BodyCounts       map[string]int `json:"body_counts"`
}

func countsOf(s fakeprovider.Stats) counts {
	c := counts{
		LiveConnections:  s.LiveConnections,
		PeakConnections:  s.PeakConnections,
		TotalConnections: s.TotalConnections,
		TotalStats:       s.ByVerb["STAT"],
		TotalBodies:      s.ByVerb["BODY"],
		StatCounts:       map[string]int{},
		BodyCounts:       map[string]int{},
	}
	for id, verbs := range s.ByMsgID {
		if n := verbs["STAT"]; n > 0 {
			c.StatCounts[id] = n
		}
		if n := verbs["BODY"]; n > 0 {
			c.BodyCounts[id] = n
		}
	}
	return c
}
