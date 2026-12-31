// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FormSchema, Question } from '@gratis-gis/form-schema';
import { buildVoiceCard, exampleNumber, numberWords, spokenOf, MAX_CHOICES } from './voice-card';

const form = (questions: unknown[]): Pick<FormSchema, 'title' | 'questions'> => ({
  title: 'Transect',
  questions: questions as Question[],
});

const choice = (label: string) => ({ value: label.toLowerCase(), label });

describe('spokenOf', () => {
  it('matches the phones: lowercase, punctuation gone', () => {
    expect(spokenOf('Cover (%)')).toBe('cover');
    expect(spokenOf('  Tree  height, m ')).toBe('tree height m');
  });
});

describe('numberWords', () => {
  it('says numbers the way the phones parse them', () => {
    expect(numberWords(0)).toBe('zero');
    expect(numberWords(40)).toBe('forty');
    expect(numberWords(45)).toBe('forty five');
    expect(numberWords(105)).toBe('one hundred five');
    expect(numberWords(2.5)).toBe('two point five');
    expect(numberWords(1500)).toBe('1500');
  });
});

describe('exampleNumber', () => {
  it('stays inside the range', () => {
    expect(exampleNumber('integer', 0, 100)).toBe(40);
    expect(exampleNumber('integer', 0, 10)).toBe(3);
    expect(exampleNumber('integer', 500, 900)).toBe(500);
    expect(exampleNumber('number', 0, 1)).toBe(0.5);
    expect(exampleNumber('number')).toBe(2.5);
  });
  it('gives nothing when no non-negative value fits', () => {
    expect(exampleNumber('integer', -10, -1)).toBeNull();
  });
});

describe('buildVoiceCard', () => {
  it('lists the voice questions in form order with examples', () => {
    const card = buildVoiceCard(
      form([
        { id: 'species', type: 'select-one', label: 'Species', choices: [choice('Coyote brush'), choice('Toyon')] },
        { id: 'cover', type: 'number', label: 'Cover', min: 0, max: 100 },
        { id: 'count', type: 'integer', label: 'Count' },
        { id: 'flowering', type: 'boolean', label: 'Flowering' },
        { id: 'note', type: 'text', label: 'Note' },
      ]),
    );
    expect(card.fields.map((f) => f.spoken)).toEqual(['species', 'cover', 'count', 'flowering', 'note']);
    expect(card.fields[0]).toMatchObject({ kind: 'pick', choices: ['Coyote brush', 'Toyon'], example: 'species coyote brush' });
    expect(card.fields[1]).toMatchObject({ range: '0 to 100', example: 'cover two point five' });
    expect(card.fields[2]).toMatchObject({ range: 'whole number', example: 'count forty' });
    expect(card.fields[3]).toMatchObject({ example: 'flowering yes' });
    expect(card.fields[4]).toMatchObject({ kind: 'text', example: 'note' });
    expect(card.byTouch).toEqual([]);
  });

  it('leaves out what the phones leave on the screen, and says so', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'number', label: 'Area', calculate: 'x' },
        { id: 'b', type: 'text', label: 'Locked', readOnly: true },
        { id: 'c', type: 'text', label: 'Gone', visible: false },
        { id: 'd', type: 'photo', label: 'Photo' },
        { id: 'e', type: 'date', label: 'Seen on' },
        { id: 'f', type: 'email', label: 'Email' },
        { id: 'g', type: 'select-many', label: 'Threats', choices: [choice('Fire')] },
        { id: 'h', type: 'slider', label: 'Vigor' },
        { id: 'i', type: 'note', label: 'Read this first' },
        { id: 'j', type: 'geopoint', label: 'Where' },
        { id: 'k', type: 'group', label: 'Visits', repeat: { min: 0 }, children: [{ id: 'k1', type: 'text', label: 'Visit note' }] },
        { id: 'l', type: 'select-one', label: 'Empty list', choices: [] },
      ]),
    );
    expect(card.fields).toEqual([]);
    expect(card.byTouch).toEqual(['Photo', 'Seen on', 'Email', 'Threats', 'Vigor', 'Visits', 'Empty list']);
  });

  it('reads into plain groups, not into repeating ones', () => {
    const card = buildVoiceCard(
      form([{ id: 'g', type: 'group', label: 'Plant', children: [{ id: 'h', type: 'integer', label: 'Height' }] }]),
    );
    expect(card.fields.map((f) => f.spoken)).toEqual(['height']);
  });

  it('drops both of two questions that sound the same', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'text', label: 'Notes' },
        { id: 'b', type: 'text', label: 'notes!' },
        { id: 'c', type: 'integer', label: 'Count' },
      ]),
    );
    expect(card.fields.map((f) => f.spoken)).toEqual(['count']);
    expect(card.byTouch).toEqual(['Notes', 'notes!']);
  });

  it('marks a question that only shows for some answers', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'boolean', label: 'Dead' },
        { id: 'b', type: 'text', label: 'Cause', visibleIf: { op: 'eq' } },
      ]),
    );
    expect(card.fields.map((f) => f.sometimes)).toEqual([false, true]);
  });

  it('does not offer a pick entry that sounds like a command', () => {
    const card = buildVoiceCard(
      form([{ id: 's', type: 'select-one', label: 'Status', choices: [choice('Open'), choice('Done'), choice('Note'), choice('Closed')] }]),
    );
    expect(card.fields[0]!.choices).toEqual(['Open', 'Closed']);
    expect(card.fields[0]!.unsayable).toEqual(['Done', 'Note']);
  });

  it('caps a long list and counts the rest', () => {
    const many = Array.from({ length: MAX_CHOICES + 6 }, (_, i) => choice(`Species ${i}`));
    const card = buildVoiceCard(form([{ id: 's', type: 'select-one', label: 'Plant', choices: many }]));
    expect(card.fields[0]!.choices).toHaveLength(MAX_CHOICES);
    expect(card.fields[0]!.moreChoices).toBe(6);
  });
});
