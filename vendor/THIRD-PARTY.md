# Bundled third-party software: the Python sandbox

LearnHarness is AGPL-3.0-only (see `../LICENSE`). The Python sandbox (`src/agent/python/`) ships the
files below with the app. Nothing is downloaded at run time. Only the fonts are modified (subsetted).

## Pyodide 314.0.8 — MPL-2.0

`pyodide/pyodide.mjs`, `pyodide.asm.mjs`, `pyodide.asm.wasm`, `python_stdlib.zip` and
`pyodide-lock.json` from the Pyodide 314.0.8 release (https://cdn.jsdelivr.net/pyodide/v314.0.8/full/),
unmodified. `scripts/setup-pyodide.mjs` downloads them and checks each against a sha256 taken from the
npm package `pyodide@314.0.8`.

Pyodide is licensed under the Mozilla Public License 2.0, Copyright the Pyodide contributors. The full
text is `licenses/MPL-2.0.txt`, which is Pyodide's own `LICENSE` at tag 314.0.8. The source code of these
files is available at https://github.com/pyodide/pyodide/tree/314.0.8. Pyodide contains CPython 3.14.2
(https://github.com/python/cpython/tree/v3.14.2) compiled to WebAssembly with Emscripten 5.0.3.

## CPython 3.14.2 — PSF License Version 2

`pyodide.asm.wasm` and `python_stdlib.zip` contain CPython 3.14.2, Copyright (c) 2001 Python Software
Foundation; All Rights Reserved. Its license is `licenses/CPython-LICENSE.txt`, which is CPython's own
`LICENSE` at tag v3.14.2, unmodified.

CPython incorporates third-party code under other licenses, among them expat, libffi, zlib, libmpdec and
mimalloc. CPython's notices for that code are in `licenses/CPython-incorporated-software.rst`, which is
CPython's `Doc/license.rst` at tag v3.14.2, unmodified (its section "Licenses and Acknowledgements for
Incorporated Software").

## Python packages

The wheels in `pyodide/` are the Pyodide 314.0.8 builds named in its `pyodide-lock.json`, unmodified and
checked against the lock's sha256. Each wheel carries its upstream license files in its `.dist-info`
directory; the matplotlib wheel also carries the DejaVu and STIX font licenses in
`matplotlib/mpl-data/fonts/ttf/`. Pyodide's build recipes: https://github.com/pyodide/pyodide/tree/314.0.8/packages

| Package | Version | License | Source |
| --- | --- | --- | --- |
| numpy | 2.4.6 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | https://github.com/numpy/numpy |
| matplotlib | 3.10.8 | Matplotlib License (PSF-based) | https://github.com/matplotlib/matplotlib |
| sympy | 1.14.0 | BSD-3-Clause | https://github.com/sympy/sympy |
| mpmath | 1.4.1 | BSD-3-Clause | https://github.com/mpmath/mpmath |
| contourpy | 1.3.3 | BSD-3-Clause | https://github.com/contourpy/contourpy |
| cycler | 0.12.1 | BSD-3-Clause | https://github.com/matplotlib/cycler |
| fonttools | 4.62.1 | MIT | https://github.com/fonttools/fonttools |
| kiwisolver | 1.5.0 | BSD-3-Clause | https://github.com/nucleic/kiwi |
| packaging | 26.1 | Apache-2.0 OR BSD-2-Clause | https://github.com/pypa/packaging |
| pillow | 12.2.0 | MIT-CMU | https://github.com/python-pillow/Pillow |
| pyparsing | 3.3.2 | MIT | https://github.com/pyparsing/pyparsing |
| python-dateutil | 2.9.0.post0 | Apache-2.0 AND BSD-3-Clause | https://github.com/dateutil/dateutil |
| pytz | 2026.1.post1 | MIT | https://github.com/stub42/pytz |
| six | 1.17.0 | MIT | https://github.com/benjaminp/six |

## Noto Sans SC — OFL-1.1

`fonts/NotoSansSC-Regular.gb2312.otf` and `fonts/NotoSansSC-Bold.gb2312.otf` are GB2312 subsets of Noto
Sans SC 2.004 (© 2014-2021 Adobe), a Modified Version under the SIL Open Font License 1.1
(`fonts/LICENSE`). The upstream files, their sha256 and the exact subsetting recipe are in
`fonts/README.md` and `fonts/make-subsets.sh`.
