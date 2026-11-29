// Command fakewopi runs the fake WOPI host of the browser tests as its own
// process. It keeps its files, tokens, and locks while an editor server stops
// and starts, and two editor servers can use it together. It has no
// authentication: it listens on a loopback address only.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fakehost"
)

func main() {
	if err := run(); err != nil {
		slog.Error("fakewopi stopped", "error", err)
		os.Exit(1)
	}
}

func run() error {
	listen := flag.String("listen", "127.0.0.1:8081", "loopback address to listen on")
	publicURL := flag.String("public-url", "", "URL of this host in a WOPISrc (default http://<listen>)")
	flag.Parse()

	if *publicURL == "" {
		*publicURL = "http://" + *listen
	}
	if !fakehost.IsLoopbackURL("http://"+*listen) || !fakehost.IsLoopbackURL(*publicURL) {
		return fmt.Errorf("the fake WOPI host has no authentication: -listen and -public-url must be loopback addresses")
	}
	if _, _, err := net.SplitHostPort(*listen); err != nil {
		return fmt.Errorf("bad -listen %q: %w", *listen, err)
	}

	host := fakehost.New()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	host.Mount(mux, *publicURL)
	srv := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 10 * time.Second}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	serveErr := make(chan error, 1)
	go func() {
		slog.Info("fakewopi listening", "addr", *listen, "public_url", *publicURL)
		serveErr <- srv.ListenAndServe()
	}()

	select {
	case err := <-serveErr:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-ctx.Done():
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}
