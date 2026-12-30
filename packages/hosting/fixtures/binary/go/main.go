// Compiled-binary fixture (test code): /health, / (an env value and the artifact's marker file) and /__log.
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
)

func main() {
	raw, err := os.ReadFile("marker.txt") // relative to the artifact directory, the working directory
	if err != nil {
		log.Fatal(err)
	}
	marker := strings.TrimSpace(string(raw))

	http.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "ok") })
	http.HandleFunc("/__log", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Printf("secret-in-log: %s\n", os.Getenv("FIXTURE_SECRET"))
		fmt.Fprint(w, "logged")
	})
	http.HandleFunc("/{$}", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"marker": marker, "lang": "go", "env": os.Getenv("FIXTURE_GREETING"), "database": os.Getenv("DATABASE_URL"),
		})
	})
	log.Fatal(http.ListenAndServe(net.JoinHostPort(os.Getenv("HOST"), os.Getenv("PORT")), nil))
}
