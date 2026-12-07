#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Builds clients/ios/GratisField/Localizable.xcstrings from the Android string resources.

The Android app is the source of truth for copy: one string, one key, the same
words in English, French, Spanish, German and Brazilian Portuguese on both
platforms. This script reads every module's res/values*/strings.xml, converts
the Android format specifiers to Apple ones, and writes one String Catalog.

    python3 tools/android_strings_to_xcstrings.py           # write the catalog
    python3 tools/android_strings_to_xcstrings.py --check   # exit 1 if it is out of date

The catalog is committed, and CI runs --check, so a string added on Android
without regenerating this file fails the build. Keys are the Android resource
names. A language missing a key falls back to English at runtime, as on Android.
"""
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
ANDROID = (HERE / '../../android').resolve()
OUT = (HERE / '../GratisField/Localizable.xcstrings').resolve()

# Android qualifier directory -> Apple language code.
LANGS = {
    'values': 'en',
    'values-fr': 'fr',
    'values-es': 'es',
    'values-de': 'de',
    'values-pt-rBR': 'pt-BR',
}


def unescape(text: str) -> str:
    """Android's string escapes: \\' \\" \\n \\t \\@ \\? \\\\ and \\uXXXX."""
    out, i = [], 0
    while i < len(text):
        c = text[i]
        if c == '\\' and i + 1 < len(text):
            n = text[i + 1]
            if n == 'u' and re.fullmatch(r'[0-9a-fA-F]{4}', text[i + 2:i + 6] or ''):
                out.append(chr(int(text[i + 2:i + 6], 16)))
                i += 6
                continue
            out.append({'n': '\n', 't': '\t'}.get(n, n))
            i += 2
            continue
        out.append(c)
        i += 1
    return ''.join(out)


SPEC = re.compile(r'%(?:(\d+)\$)?([-#+ 0,(]*\d*(?:\.\d+)?)([sdf%])')


LONE_PERCENT = re.compile(r'%(?!(?:\d+\$)?[-#+ 0,(]*\d*(?:\.\d+)?[sdf%])')


# Strings whose last sentence is about Android only (the version it needs). iOS shows the rest.
DROP_LAST_SENTENCE = {'account_save_gallery_hint'}


def convert_specs(text: str) -> str:
    """%1$s -> %1$@, %2$d -> %2$lld, %.1f stays, %% stays. Anything else is an error."""
    if LONE_PERCENT.search(text.replace('%%', '')):
        raise SystemExit(f'unsupported format specifier in: {text!r}')
    def sub(m):
        pos, flags, conv = m.group(1), m.group(2), m.group(3)
        if conv == '%':
            return '%%'
        apple = {'s': '@', 'd': 'lld', 'f': 'f'}[conv]
        return '%' + (pos + '$' if pos else '') + flags + apple
    return SPEC.sub(sub, text)


def text_of(el: ET.Element) -> str:
    if el.get('formatted') == 'false':
        raise SystemExit(f'formatted="false" is not handled: {el.get("name")}')
    raw = ''.join(el.itertext())
    # Android collapses runs of whitespace; this script does not, so refuse such input
    # rather than ship different text. Only a single trim is applied, as Android does
    # for a string without quotes.
    if '\n' in raw.strip() or re.search(r'\s{2,}', raw.strip()):
        raise SystemExit(f'newline or run of whitespace in {el.get("name")!r}: write \\n or a single space')
    raw = raw.strip()
    if len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':
        raw = raw[1:-1]
    return convert_specs(unescape(raw))


def unit(value: str) -> dict:
    return {'stringUnit': {'state': 'translated', 'value': value}}


def load() -> dict:
    # key -> lang -> str | {category: str}
    table: dict = {}
    owner: dict = {}
    files = sorted(p for p in ANDROID.rglob('res/values*/strings.xml') if '/build/' not in p.as_posix())
    for path in files:
        qualifier = path.parent.name
        lang = LANGS.get(qualifier)
        if lang is None:
            continue
        parts = path.relative_to(ANDROID).parts
        module = '/'.join(parts[:2]) if parts[0] in ('feature', 'device', 'core') else parts[0]
        for el in ET.parse(path).getroot():
            if el.get('translatable') == 'false':
                continue
            name = el.get('name')
            if el.tag == 'string':
                value = text_of(el)
                if name in DROP_LAST_SENTENCE:
                    value = value.rsplit('. ', 1)[0] + '.'
            elif el.tag == 'plurals':
                value = {i.get('quantity'): text_of(i) for i in el.findall('item')}
                if 'other' not in value:
                    raise SystemExit(f'plurals {name} has no "other" item')
                # The count is the one integer argument, %1$d. Other arguments (strings) may follow it.
                for t in value.values():
                    ints = re.findall(r'%(\d+)\$[-#+ 0,(]*\d*d', t) + re.findall(r'%(?!\d+\$)[-#+ 0,(]*\d*d', t)
                    if len(ints) > 1 or (ints and ints[0] != '1'):
                        raise SystemExit(f'plurals {name}: only %1$d may be an integer argument, which the catalog cannot express more of')
            else:
                continue
            if lang == 'en':
                if name in owner and owner[name] != module:
                    raise SystemExit(f'duplicate string name {name} in {owner[name]} and {module}')
                owner[name] = module
            table.setdefault(name, {})[lang] = value
    return table


def build(table: dict) -> dict:
    strings = {}
    for name in sorted(table):
        locs = {}
        for lang in LANGS.values():
            v = table[name].get(lang)
            if v is None:
                continue
            if isinstance(v, dict):
                locs[lang] = {'variations': {'plural': {q: unit(s) for q, s in sorted(v.items())}}}
            else:
                locs[lang] = unit(v)
        strings[name] = {'extractionState': 'manual', 'localizations': locs}
    return {'sourceLanguage': 'en', 'strings': strings, 'version': '1.0'}


def main() -> int:
    table = load()
    if not table:
        raise SystemExit('no Android strings found')
    text = json.dumps(build(table), indent=2, ensure_ascii=False, sort_keys=False) + '\n'
    if '--check' in sys.argv:
        current = OUT.read_text(encoding='utf-8') if OUT.exists() else ''
        if current != text:
            print(f'{OUT.relative_to(HERE.parent.parent.parent)} is out of date. Run: python3 clients/ios/tools/android_strings_to_xcstrings.py')
            return 1
        print(f'ok: {len(table)} strings up to date')
        return 0
    OUT.write_text(text, encoding='utf-8')
    print(f'wrote {len(table)} strings to {OUT}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
