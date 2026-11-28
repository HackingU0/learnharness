#!/usr/bin/env bash
# 重新生成本目录中的两个 Noto Sans SC GB2312 子集（来源与说明见 README.md）。
# 需要：curl、shasum、python3（只用标准库的 gb2312 编解码器）、fontTools 4.62.1 的 pyftsubset。
#   pip install fonttools==4.62.1
#   bash vendor/fonts/make-subsets.sh <输出目录>
# 输出与已提交的文件逐字节相同；结尾打印的 sha256 可以和 README.md 对照。
set -euo pipefail
OUT="${1:?用法：make-subsets.sh <输出目录>}"
COMMIT=165c01b46ea533872e002e0785ff17e44f6d97d8
BASE="https://raw.githubusercontent.com/notofonts/noto-cjk/$COMMIT/Sans/SubsetOTF/SC"
mkdir -p "$OUT"

fetch() { # <文件名> <sha256>
	curl -fsSL -o "$OUT/$1" "$BASE/$1"
	echo "$2  $OUT/$1" | shasum -a 256 -c -
}
fetch NotoSansSC-Regular.otf faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9
fetch NotoSansSC-Bold.otf c6cb5a93abaa9edc8ee7463b7ebb7f42d618d40e6ed2f7a5371c97b0b64767c0

# GB2312 的全部 7445 个字符：682 个符号、3755 个一级汉字、3008 个二级汉字。
python3 -I -c '
import pathlib, sys
chars = []
for hi in range(0xA1, 0xF8):
    for lo in range(0xA1, 0xFF):
        try:
            chars.append(bytes([hi, lo]).decode("gb2312"))
        except UnicodeDecodeError:
            pass
pathlib.Path(sys.argv[1]).write_text("".join(chars), encoding="utf-8")
print(len(chars), "GB2312 characters")
' "$OUT/gb2312.txt"

# 另加拉丁、希腊、常用标点、字母式符号、箭头、数学运算符、CJK 标点和全角字符。
# 去掉竖排、OpenType 布局表和 hinting：matplotlib 只做横排，并且默认用 FreeType 自动 hinting。
UNICODES="U+0020-007E,U+00A0-00FF,U+0370-03FF,U+2000-206F,U+2100-214F,U+2190-21FF,U+2200-22FF,U+3000-303F,U+FF00-FFEF"
for weight in Regular Bold; do
	pyftsubset "$OUT/NotoSansSC-$weight.otf" --unicodes="$UNICODES" --text-file="$OUT/gb2312.txt" \
		--layout-features= --no-layout-closure --no-hinting \
		--drop-tables+=vhea,vmtx,VORG,BASE,DSIG,GDEF,GPOS,GSUB --name-IDs='*' --notdef-outline \
		--output-file="$OUT/NotoSansSC-$weight.gb2312.otf"
done
shasum -a 256 "$OUT"/NotoSansSC-*.gb2312.otf
