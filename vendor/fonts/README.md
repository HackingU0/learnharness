# Noto Sans SC（GB2312 子集）

Python 沙箱里的 matplotlib 用这两个字体画中文标题、坐标轴和图例。它们随应用一起发布，由 `src/agent/python/` 在每次运行前装进 Pyodide，并设为首选字体。

| 文件 | 字节数 | sha256 |
| --- | --- | --- |
| `NotoSansSC-Regular.gb2312.otf` | 1,558,052 | `7bc82aeafe3ed71e6a374b993c2e0bd9f24164c298ee701c84e7420084f505c0` |
| `NotoSansSC-Bold.gb2312.otf` | 1,552,544 | `8efdb24002472512c298878c3b2fea6b49c62976640f777a7f9f60b9ffc40c6b` |

## 来源

- 仓库：[notofonts/noto-cjk](https://github.com/notofonts/noto-cjk)，提交 `165c01b46ea533872e002e0785ff17e44f6d97d8`（2021-04-30，Sans 2.004）。到 2024-09-19 的 `main`（`f8d157532fbfaeda587e826d4cd5b21a49186f7c`）为止，这两个文件没有再变过。
- `Sans/SubsetOTF/SC/NotoSansSC-Regular.otf`：8,331,336 字节，sha256 `faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9`。
- `Sans/SubsetOTF/SC/NotoSansSC-Bold.otf`：8,543,168 字节，sha256 `c6cb5a93abaa9edc8ee7463b7ebb7f42d618d40e6ed2f7a5371c97b0b64767c0`。
- 字体内的版权声明（name ID 0）：`© 2014-2021 Adobe (http://www.adobe.com/).`

## 许可

SIL Open Font License 1.1。`LICENSE` 是上游 `Sans/LICENSE` 的原文（sha256 `6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2`）。

子集属于 OFL 所说的修改版本（Modified Version）。上游没有声明保留字体名称（Reserved Font Name），所以子集沿用原来的字体名 Noto Sans SC。英文 name 记录（ID 0–14，包括版权和许可声明）全部保留；pyftsubset 按默认设置去掉了 3 条简体中文语言的 name 记录。

## 怎么生成的

工具是 fontTools 4.62.1 的 `pyftsubset`。字符集是 GB2312 的全部 7445 个字符（682 个符号、3755 个一级汉字、3008 个二级汉字，取自 Python 标准库的 `gb2312` 编解码器），再加上拉丁、希腊、常用标点、字母式符号、箭头、数学运算符、CJK 标点和全角字符。竖排表、OpenType 布局表和 hinting 都去掉了：matplotlib 只做横排，并且默认用 FreeType 的自动 hinting。

每个字重的命令（`gb2312.txt` 是上面那 7445 个字符）：

```sh
pyftsubset NotoSansSC-Regular.otf \
  --unicodes=U+0020-007E,U+00A0-00FF,U+0370-03FF,U+2000-206F,U+2100-214F,U+2190-21FF,U+2200-22FF,U+3000-303F,U+FF00-FFEF \
  --text-file=gb2312.txt \
  --layout-features= --no-layout-closure --no-hinting \
  --drop-tables+=vhea,vmtx,VORG,BASE,DSIG,GDEF,GPOS,GSUB --name-IDs='*' --notdef-outline \
  --output-file=NotoSansSC-Regular.gb2312.otf
```

粗体把两处 `Regular` 换成 `Bold`。[`make-subsets.sh`](make-subsets.sh) 会下载两个源文件、校验 sha256、生成字符表并跑完两个命令，输出与这里提交的文件逐字节相同：

```sh
pip install fonttools==4.62.1
bash vendor/fonts/make-subsets.sh /tmp/noto-subset
```

## 已知限制

- GB2312 之外的字（例如“啰”）以及繁体、日文专用字显示为方框，matplotlib 会给出缺字警告，沙箱把它写进图形报告。
- 没有斜体：拉丁文斜体也按正体显示。数学公式（mathtext）用 matplotlib 自带的字体，不受影响。
