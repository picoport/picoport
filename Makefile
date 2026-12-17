.PHONY: build check install-dev load release site test test-e2e
export WRANGLER_SEND_METRICS := false
export WRANGLER_HIDE_BANNER := true

install-dev:
	npm --prefix worker ci
	cargo fetch --locked --manifest-path cli/Cargo.toml

build:
	cargo build --locked --manifest-path cli/Cargo.toml

release:
	cargo build --release --locked --manifest-path cli/Cargo.toml

# Local preview only. Use a separate target directory from any installed binary.
LOAD_TARGET ?= $(CURDIR)/tmp/load-target
load:
	@CARGO_TARGET_DIR="$(abspath $(LOAD_TARGET))" cargo build --release --locked --manifest-path cli/Cargo.toml --bin picoport
	@PICOPORT_TEST_BIN_DIR="$(abspath $(LOAD_TARGET))/release" node tests/load.mjs $(LOAD_ARGS)

# The static page links to a snapshot of committed sources, never local credentials.
site:
	git archive --format=zip --prefix=picoport/ -o site/picoport-source.zip HEAD \
		cli worker tests docs protocol LICENSE README.md PLAN.md Makefile .gitignore .nvmrc \
		Activer-Picoport.command Activer-XPO.command site agent-setup skills

test-e2e: build
	node --test tests/e2e.mjs

test: test-e2e
	node --test tests/installer.test.mjs tests/site.test.mjs
	cargo test --locked --manifest-path cli/Cargo.toml
	npm --prefix worker test

check: test release
	cargo fmt --manifest-path cli/Cargo.toml --check
	cargo clippy --locked --manifest-path cli/Cargo.toml --all-targets -- -D warnings
	npm --prefix worker run check
	npm --prefix worker run test:hosts
