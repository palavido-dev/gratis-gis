// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  addStop,
  answerToRoute,
  lineFigures,
  lineStateOf,
  moveStop,
  offeredProfiles,
  previewStillFits,
  removeStop,
  replaceStop,
  routeMax,
  routeMin,
  routeStopsProblem,
  routeToAnswer,
  startProfile,
  type RouteState,
} from './route-draw';

const a: [number, number] = [-122.4, 37.77];
const b: [number, number] = [-122.41, 37.78];
const c: [number, number] = [-122.42, 37.79];
const base: RouteState = { stops: [a, b, c], profile: 'auto' };

describe('route stops', () => {
  it('limits stops to the question, never past 2 to 10', () => {
    expect(routeMax(undefined)).toBe(10);
    expect(routeMax(4)).toBe(4);
    expect(routeMax(50)).toBe(10);
    expect(routeMax(1)).toBe(10);
    expect(routeMin(undefined, 10)).toBe(2);
    expect(routeMin(5, 4)).toBe(4);
    expect(routeMin(1, 10)).toBe(2);
  });

  it('adds, replaces, removes and reorders without touching the original', () => {
    expect(addStop(base, [1, 1], 10).stops).toHaveLength(4);
    expect(addStop(base, [1, 1], 3)).toBe(base);
    expect(replaceStop(base, 1, [9, 9]).stops[1]).toEqual([9, 9]);
    expect(replaceStop(base, 7, [9, 9])).toBe(base);
    expect(removeStop(base, 0).stops).toEqual([b, c]);
    expect(moveStop(base, 0, 2).stops).toEqual([b, c, a]);
    expect(moveStop(base, 2, 0).stops).toEqual([c, a, b]);
    expect(moveStop(base, 1, 1)).toBe(base);
    expect(base.stops).toEqual([a, b, c]);
  });
});

describe('route answers', () => {
  it('keeps only the stops and the way of travelling, rounded', () => {
    const state = answerToRoute({ waypoints: [[-122.123456789, 37.1], [-122.2, 37.2]], profile: 'walking', geometry: {}, distanceMeters: 5 });
    expect(state).toEqual({ stops: [[-122.123456789, 37.1], [-122.2, 37.2]], profile: 'pedestrian' });
    expect(routeToAnswer(state)).toEqual({ waypoints: [[-122.1234568, 37.1], [-122.2, 37.2]], profile: 'pedestrian' });
  });

  it('reads nothing from an answer with no usable stops', () => {
    expect(answerToRoute(null)).toBeNull();
    expect(answerToRoute({ waypoints: ['x'] })).toBeNull();
    expect(answerToRoute([1, 2])).toBeNull();
    expect(routeToAnswer(null)).toBeNull();
    expect(routeToAnswer({ stops: [], profile: 'auto' })).toBeNull();
  });

  it('reports the line state and figures only as the portal wrote them', () => {
    expect(lineStateOf({ routeState: 'pending' })).toBe('pending');
    expect(lineStateOf({ routeState: 'weird' })).toBeNull();
    expect(lineStateOf(null)).toBeNull();
    expect(lineFigures({ routeState: 'engine', distanceMeters: 1200, durationSec: 300 })).toEqual({ meters: 1200, seconds: 300 });
    expect(lineFigures({ routeState: 'straight', distanceMeters: 1200, durationSec: 300 })).toBeNull();
  });
});

describe('ways of travelling', () => {
  it('offers the question\'s list cut down to what the portal can route', () => {
    expect(offeredProfiles(undefined, ['auto', 'pedestrian', 'bicycle'])).toEqual(['auto', 'pedestrian', 'bicycle']);
    expect(offeredProfiles(['bicycle', 'auto'], ['auto', 'bicycle'])).toEqual(['bicycle', 'auto']);
    expect(offeredProfiles(['walking', 'truck'], ['auto', 'pedestrian'])).toEqual(['pedestrian']);
    expect(offeredProfiles(['bicycle'], [])).toEqual([]);
  });

  it('starts with the question\'s choice when it is offered', () => {
    expect(startProfile('cycling', ['auto', 'bicycle'])).toBe('bicycle');
    expect(startProfile('cycling', ['auto'])).toBe('auto');
    expect(startProfile(undefined, ['pedestrian', 'auto'])).toBe('pedestrian');
  });
});

describe('route checks', () => {
  it('names the problem with the stops', () => {
    expect(routeStopsProblem(null, 2, 10, ['auto'])).toBeNull();
    expect(routeStopsProblem({ stops: [a], profile: 'auto' }, 2, 10, ['auto'])).toBe('Pick at least 2 stops on the map.');
    expect(routeStopsProblem({ stops: [a, a], profile: 'auto' }, 2, 10, ['auto'])).toBe('Two stops in a row are the same place.');
    expect(routeStopsProblem(base, 2, 10, ['auto'])).toBeNull();
  });
});

describe('a road preview that comes back late', () => {
  it('is kept only while the stops and the way of travelling are the ones it was asked for', () => {
    expect(previewStillFits(base, { ...base })).toBe(true);
    expect(previewStillFits(base, addStop(base, [-122.5, 37.8], 10))).toBe(false);
    expect(previewStillFits(base, replaceStop(base, 1, [-122.5, 37.8]))).toBe(false);
    expect(previewStillFits(base, removeStop(base, 2))).toBe(false);
    expect(previewStillFits(base, moveStop(base, 0, 1))).toBe(false);
    expect(previewStillFits(base, { ...base, profile: 'pedestrian' })).toBe(false);
    expect(previewStillFits(base, null)).toBe(false);
  });
});
