#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Build the iOS icon set from the Android app's Lucide vector drawables, so both apps draw the same icons.

Reads clients/android/core/design/src/main/res/drawable/ic_lucide_*.xml and writes one template SVG image set per
icon under GratisField/Assets.xcassets/Lucide/. The asset name is `lucide_<name>` (underscores, as in the Android file).
Run it after the Android icons change: python3 clients/ios/tools/android_icons_to_assets.py
"""
import json
import shutil
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
ANDROID = HERE.parent.parent / 'android' / 'core' / 'design' / 'src' / 'main' / 'res' / 'drawable'
OUT = HERE.parent / 'GratisField' / 'Assets.xcassets' / 'Lucide'
NS = '{http://schemas.android.com/apk/res/android}'


def attr(el, name):
    return el.get(NS + name)


def svg_of(root) -> str:
    w = float(attr(root, 'viewportWidth'))
    h = float(attr(root, 'viewportHeight'))
    parts = []
    for p in root.iter('path'):
        d = attr(p, 'pathData')
        fill = attr(p, 'fillColor')
        stroke = attr(p, 'strokeColor')
        bits = [f'd="{d}"', 'fill="black"' if fill and fill.upper() != '#00000000' else 'fill="none"']
        if stroke:
            bits.append('stroke="black"')
            bits.append(f'stroke-width="{attr(p, "strokeWidth") or 1}"')
            bits.append(f'stroke-linecap="{attr(p, "strokeLineCap") or "butt"}"')
            bits.append(f'stroke-linejoin="{attr(p, "strokeLineJoin") or "miter"}"')
        parts.append('  <path ' + ' '.join(bits) + '/>')
    body = '\n'.join(parts)
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="{w:g}" height="{h:g}" viewBox="0 0 {w:g} {h:g}">\n{body}\n</svg>\n'


def main():
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    (OUT / 'Contents.json').write_text(json.dumps({'info': {'author': 'xcode', 'version': 1}}, indent=2) + '\n')
    count = 0
    for path in sorted(ANDROID.glob('ic_lucide_*.xml')):
        name = 'lucide_' + path.stem[len('ic_lucide_'):]
        folder = OUT / (name + '.imageset')
        folder.mkdir()
        (folder / (name + '.svg')).write_text(svg_of(ET.parse(path).getroot()))
        (folder / 'Contents.json').write_text(json.dumps({
            'images': [{'filename': name + '.svg', 'idiom': 'universal'}],
            'info': {'author': 'xcode', 'version': 1},
            'properties': {'preserves-vector-representation': True, 'template-rendering-intent': 'template'},
        }, indent=2) + '\n')
        count += 1
    print(f'wrote {count} icons to {OUT}')


if __name__ == '__main__':
    main()
