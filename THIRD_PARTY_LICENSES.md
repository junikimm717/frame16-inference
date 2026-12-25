# Third-Party Licenses & Notices

This repository is licensed under the MIT License ([LICENSE](LICENSE)), except for the third-party components listed below, which retain their original licenses and copyright notices.

## Engine Patch Base

- **`llama.cpp` (`engine/patches/v14-full.patch` targets `ggml-org/llama.cpp` tag `b13119`)**
  - License: MIT License
  - Copyright (c) 2023-2026 The ggml authors
  - Source: https://github.com/ggml-org/llama.cpp

## Vendored Frontend Assets (`framechat/web/vendor/`)

- **Preact & htm** (`framechat/web/vendor/preact-htm.js`)
  - License: MIT License
  - Preact: Copyright (c) 2015-present Jason Miller (https://github.com/preactjs/preact)
  - htm: Copyright (c) 2018-present Jason Miller (https://github.com/developit/htm)
- **KaTeX** (`framechat/web/vendor/katex/`)
  - License: MIT License
  - Copyright (c) 2013-2020 Khan Academy and other contributors (https://github.com/KaTeX/KaTeX)
- **D3 v7.9.0** (`framechat/web/vendor/d3/d3.min.js`)
  - License: ISC License
  - Copyright (c) 2010-2023 Mike Bostock (https://github.com/d3/d3)

## Embedded Dictionary Data (`translate/words/ko.txt`)

- **`translate/words/ko.txt`** (embedded into `translate/tl` via `//go:embed words/ko.txt` in `translate/slip.go`)
  - Derived from `hunspell-dict-ko 0.7.0` (https://spellcheck-ko.github.io/)
  - License: Tri-licensed under **MPL 1.1 / GPL 2.0 / LGPL 2.1**
  - This file is NOT covered by the repository's MIT License and remains subject to the terms of MPL 1.1 / GPL 2.0 / LGPL 2.1.

## External Dependencies (Not Distributed in This Repository)

- **Model weights (`models/`, gitignored):** Users download GGUF model weights separately under their respective upstream model licenses (e.g., Gemma Terms of Use, Qwen model license).
- **Pi coding agent (`client/node_modules/`, gitignored):** Installed via `npm` from `@earendil-works/pi-coding-agent` under its upstream license.
