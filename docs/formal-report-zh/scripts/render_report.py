"""Render a local DOCX with the user's Chinese fonts and check the resulting PDF."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape
from zipfile import ZipFile

from pypdf import PdfReader

FONTS = ("STFangsong", "STHeiti", "STKaiti", "Times New Roman")
WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def renderer(custom):
    if custom:
        return custom.resolve(strict=True)
    root = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    plugin = root / "plugins/cache/openai-primary-runtime/documents"
    found = list(plugin.glob("*/skills/documents/render_docx.py"))
    if not found:
        raise SystemExit("未找到文档渲染工具，请用 --renderer 指定 render_docx.py。")
    return max(found, key=lambda entry: entry.stat().st_mtime)


def font_env(tmp):
    # The macOS headless renderer does not always discover downloaded system fonts.
    env = os.environ.copy()
    if sys.platform != "darwin" or not shutil.which("fc-match"):
        return env
    folders = {Path("/System/Library/Fonts"), Path("/System/Library/Fonts/Supplemental")}
    for font in FONTS:
        name = subprocess.check_output(["fc-match", "-f", "%{file}", font], text=True).strip()
        if name:
            folders.add(Path(name).parent)
    conf = tmp / "fonts.conf"
    conf.write_text('<fontconfig>' + ''.join(
        f'<dir>{escape(str(folder))}</dir>' for folder in sorted(folders) if folder.is_dir()
    ) + f'<cachedir>{escape(str(tmp / "cache"))}</cachedir></fontconfig>', encoding="utf-8")
    env["FONTCONFIG_FILE"] = str(conf)
    return env


def inspect_docx(source, template):
    with ZipFile(source) as doc:
        root = ET.fromstring(doc.read("word/document.xml"))
        rels = ET.fromstring(doc.read("word/_rels/document.xml.rels"))
        hyperlinks = {rel.get("Target") for rel in rels
                      if rel.get("Type", "").endswith("/hyperlink")
                      and rel.get("Target", "").startswith(("https://", "http://"))}
        text = "".join(t.text or "" for t in root.iter(WORD + "t"))
        # Official Chinese document numbers can also contain lenticular brackets.
        markers = [t for t in re.findall("〔([^〔〕]{1,160})〕", text) if not t.isdigit()]
        if template:
            if not markers or any(rel.get("TargetMode") == "External" for rel in rels):
                raise SystemExit("请核对母版占位内容或清除外部链接。")
            if any(part.startswith("word/media/") for part in doc.namelist()):
                raise SystemExit("通用母版中不应保留个案图证。")
        elif markers:
            raise SystemExit("发现疑似未填说明，请检查 " + "、".join(markers[:4]))
    return hyperlinks


def inspect_pdf(pdf, links):
    reader = PdfReader(str(pdf))
    errors, targets = [], set()
    count = len(reader.pages)
    if not count:
        raise SystemExit("输出的 PDF 为空。")
    for i, page in enumerate(reader.pages, start=1):
        box = page.mediabox
        if abs(float(box.width) - 595.3) > 1 or abs(float(box.height) - 841.9) > 1:
            errors.append(f"第{i}页纸张尺寸需检查")
        text = re.sub(r"\s+", "", page.extract_text())
        if f"第{i}页/共{count}页" not in text:
            errors.append(f"第{i}页页码或总页数需检查")
        if len(text) < 20:
            errors.append(f"第{i}页可能空白")
        for ref in page.get("/Annots", []):
            action = ref.get_object().get("/A")
            if action:
                targets.add(action.get_object().get("/URI"))
    if links - targets:
        errors.append(f"有{len(links - targets)}个 Word 链接未在 PDF 中找到，需核对跳转目标")
    raw = subprocess.check_output(["pdffonts", str(pdf)], text=True)
    for font in FONTS:
        lines = [line for line in raw.splitlines() if font.replace(" ", "") in line]
        if not lines or any(line.split()[-5] != "yes" for line in lines):
            errors.append(font + " 未检出或未完整嵌入")
    if errors:
        raise SystemExit("已生成校样，待复核\n" + "\n".join(errors))
    print(f"已检查 {count} 页、{len(links)} 个链接目标、4 个字体系列。请逐页检查图文并核验原始来源。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("docx", type=Path)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--renderer", type=Path)
    parser.add_argument("--template", action="store_true", help="仅用于不含个案的空白母版")
    args = parser.parse_args()
    src = args.docx.resolve(strict=True)
    out = args.output_dir.resolve()
    if src.suffix.lower() != ".docx":
        parser.error("输入文件应为 .docx")
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        parser.error("请指定新的校样目录，保护已有输出。")
    if not shutil.which("pdffonts"):
        parser.error("需要 Poppler 的 pdffonts。")
    links = inspect_docx(src, args.template)
    tool = renderer(args.renderer)
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="formal-report-") as tmp:
        subprocess.run([sys.executable, str(tool), str(src), "--emit_pdf",
                        "--output_dir", str(out), "--dpi", "110"],
                       env=font_env(Path(tmp)), check=True)
    inspect_pdf(out / (src.stem + ".pdf"), links)


if __name__ == "__main__":
    main()
