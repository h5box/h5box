// Multi-call one-binary entry point combining llama-cli, llama-server, llama-bench, and llama-perplexity
// (following docs/craft-onebin.md: dispatch by argv[0] basename, or subcommand if invoked as "llama").
//
// Part of h5box, linked into llama.wasm (tools/toolchain/build-llama.sh). SPDX-License-Identifier: Apache-2.0 OR MIT

#include "build-info.h"
#include "llama.h"

#include <cstdio>
#include <cstring>
#include <string>

int llama_cli(int argc, char ** argv);
int llama_server(int argc, char ** argv);
int llama_bench(int argc, char ** argv);
int llama_perplexity(int argc, char ** argv);

static std::string base_name(const char * p) {
    if (!p) return "";
    const char * slash = std::strrchr(p, '/');
    return slash ? std::string(slash + 1) : std::string(p);
}

static void print_usage(const char * prog) {
    std::fprintf(stderr,
        "Usage: %s <command> [options]\n"
        "   or invoke via symlink: llama-cli | llama-server | llama-bench | llama-perplexity\n\n"
        "Commands:\n"
        "  cli          Interactive / one-shot CLI (llama-cli)\n"
        "  server       HTTP API server with web chat UI (llama-server)\n"
        "  bench        Performance benchmark (llama-bench)\n"
        "  perplexity   Perplexity evaluation (llama-perplexity)\n"
        "  version      Show build version\n"
        "  help         Show this message\n",
        prog);
}

int main(int argc, char ** argv) {
    const std::string prog = base_name(argc > 0 ? argv[0] : "");

    if (prog == "llama-cli")        return llama_cli(argc, argv);
    if (prog == "llama-server")     return llama_server(argc, argv);
    if (prog == "llama-bench")      return llama_bench(argc, argv);
    if (prog == "llama-perplexity") return llama_perplexity(argc, argv);

    if (argc < 2) {
        print_usage(prog.empty() ? "llama" : prog.c_str());
        return 1;
    }

    const std::string cmd = argv[1];
    if (cmd == "cli")                            return llama_cli(argc - 1, argv + 1);
    if (cmd == "server" || cmd == "serve")       return llama_server(argc - 1, argv + 1);
    if (cmd == "bench")                          return llama_bench(argc - 1, argv + 1);
    if (cmd == "perplexity" || cmd == "ppl")     return llama_perplexity(argc - 1, argv + 1);
    if (cmd == "version" || cmd == "--version") {
        llama_print_build_info(llama_version(), stdout);
        return 0;
    }
    if (cmd == "help" || cmd == "--help" || cmd == "-h") {
        print_usage(prog.empty() ? "llama" : prog.c_str());
        return 0;
    }

    std::fprintf(stderr, "error: unknown llama command '%s'\n", cmd.c_str());
    print_usage(prog.empty() ? "llama" : prog.c_str());
    return 1;
}
