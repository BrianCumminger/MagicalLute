import dotSvg from '../../assets/icons/notes/dot.svg?raw';
import eighthSvg from '../../assets/icons/notes/eighth.svg?raw';
import halfSvg from '../../assets/icons/notes/half.svg?raw';
import quarterSvg from '../../assets/icons/notes/quarter.svg?raw';
import sixteenthSvg from '../../assets/icons/notes/sixteenth.svg?raw';
import sixtyfourthSvg from '../../assets/icons/notes/sixtyfourth.svg?raw';
import thirtysecondSvg from '../../assets/icons/notes/thirtysecond.svg?raw';
import tuplet3Svg from '../../assets/icons/notes/tuplet3.svg?raw';
import wholeSvg from '../../assets/icons/notes/whole.svg?raw';
import type { NoteValueKind } from '../../model/index.ts';
import { mountTemplate } from '../template.ts';

type NoteIconKind = Exclude<NoteValueKind, 'frames'>;

interface NoteIconSpec {
  readonly svg: string;
  readonly modifier: 'none' | 'dotted' | 'triplet';
  readonly flagged: boolean;
}

const NOTE_ICON_SPECS: Record<NoteIconKind, NoteIconSpec> = {
  whole: { svg: wholeSvg, modifier: 'none', flagged: false },
  'dotted-half': { svg: halfSvg, modifier: 'dotted', flagged: false },
  half: { svg: halfSvg, modifier: 'none', flagged: false },
  'dotted-quarter': { svg: quarterSvg, modifier: 'dotted', flagged: false },
  'triplet-half': { svg: halfSvg, modifier: 'triplet', flagged: false },
  quarter: { svg: quarterSvg, modifier: 'none', flagged: false },
  'dotted-eighth': { svg: eighthSvg, modifier: 'dotted', flagged: true },
  'triplet-quarter': { svg: quarterSvg, modifier: 'triplet', flagged: false },
  eighth: { svg: eighthSvg, modifier: 'none', flagged: true },
  'dotted-sixteenth': { svg: sixteenthSvg, modifier: 'dotted', flagged: true },
  'triplet-eighth': { svg: eighthSvg, modifier: 'triplet', flagged: true },
  sixteenth: { svg: sixteenthSvg, modifier: 'none', flagged: true },
  'dotted-thirtysecond': { svg: thirtysecondSvg, modifier: 'dotted', flagged: true },
  'triplet-sixteenth': { svg: sixteenthSvg, modifier: 'triplet', flagged: true },
  thirtysecond: { svg: thirtysecondSvg, modifier: 'none', flagged: true },
  sixtyfourth: { svg: sixtyfourthSvg, modifier: 'none', flagged: true },
};

/**
 * Mounts an engraved Leland SMuFL SVG note glyph (plus Leland augmentation dot or tuplet "3"
 * modifier) inside `target`. Returns `false` for raw `'frames'` so the caller renders frame text.
 */
export function mountNoteValueIcon(target: HTMLElement, kind: NoteValueKind): boolean {
  if (kind === 'frames') return false;

  const spec = NOTE_ICON_SPECS[kind];
  const wrap = document.createElement('span');
  wrap.className = `note-icon${spec.flagged ? ' is-flagged' : ''}`;

  const glyphWrap = document.createElement('span');
  glyphWrap.className = 'note-glyph';
  mountTemplate(glyphWrap, spec.svg);
  wrap.appendChild(glyphWrap);

  if (spec.modifier === 'dotted') {
    const dotWrap = document.createElement('span');
    dotWrap.className = 'note-dot';
    mountTemplate(dotWrap, dotSvg);
    wrap.appendChild(dotWrap);
  } else if (spec.modifier === 'triplet') {
    const triWrap = document.createElement('span');
    triWrap.className = 'note-triplet';
    mountTemplate(triWrap, tuplet3Svg);
    wrap.appendChild(triWrap);
  }

  target.replaceChildren(wrap);
  return true;
}
