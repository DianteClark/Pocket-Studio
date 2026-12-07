import { describe, expect, it } from 'vitest';
import type { ObjectFile, ProjectBundle } from '@pocket-studio/format';
import { ProjectDoc } from '../src/renderer/editor/document.js';
import { isWritablePath } from '../src/shared/api.js';
import {
  bounds,
  cellPlacement,
  containsPoint,
  hitTest,
  instancesInRect,
  snapInstance,
} from '../src/renderer/editor/geometry.js';

const tile: ObjectFile = {
  id: 'tile', kind: 'box', name: 'Tile', width: 16, height: 16, color: '#fff', originX: 0, originY: 0, behaviors: [],
};
const hero: ObjectFile = {
  id: 'hero', kind: 'box', name: 'Hero', width: 16, height: 16, color: '#f00', originX: 0.5, originY: 1, behaviors: [],
};

function bundle(): ProjectBundle {
  return {
    tilesets: {},
    project: { formatVersion: 3, name: 'T', resolution: { width: 320, height: 180 }, startScene: 's', pixelArt: true, backgroundColor: '#000', globals: {} },
    objects: { tile, hero },
    events: {},
    scenes: {
      s: {
        id: 's', name: 'S', width: 640, height: 360, backgroundColor: '#123456',
        layers: [
          { id: 'bg', name: 'BG', parallaxX: 1, parallaxY: 1, visible: true, instances: [{ id: 't1', object: 'tile', x: 0, y: 0 }] },
          { id: 'main', name: 'Main', parallaxX: 1, parallaxY: 1, visible: true, instances: [{ id: 'h1', object: 'hero', x: 8, y: 16 }] },
        ],
      },
    },
  };
}
const files = { scenes: { s: 'scenes/s.json' }, objects: {}, events: {}, tilesets: {} };

describe('ProjectDoc', () => {
  it('records edits for undo and redo, including the selection', () => {
    const doc = new ProjectDoc(bundle(), files);
    doc.setSelection(['h1']);
    doc.edit('Move', () => {
      doc.find('h1')!.inst.x = 100;
    });
    expect(doc.canUndo).toBe(true);
    expect(doc.undoLabel).toBe('Move');
    expect(doc.dirty.has('scenes/s.json')).toBe(true);

    doc.edit('Delete', () => doc.removeInstances(['h1']));
    expect(doc.find('h1')).toBeUndefined();
    expect(doc.selection.size).toBe(0);

    doc.undo();
    expect(doc.find('h1')!.inst.x).toBe(100);
    expect([...doc.selection]).toEqual(['h1']);
    doc.undo();
    expect(doc.find('h1')!.inst.x).toBe(8);
    expect(doc.canUndo).toBe(false);

    doc.redo();
    doc.redo();
    expect(doc.find('h1')).toBeUndefined();
    expect(doc.canRedo).toBe(false);
  });

  it('adds tilesets as new files, and undoes tileset edits like any other', () => {
    const doc = new ProjectDoc(bundle(), structuredClone(files));
    doc.addTileset({ id: 'ground', name: 'Ground', image: 'art/g.png', tileWidth: 16, tileHeight: 16, tiles: {} });
    expect(doc.dirty.has('tilesets/ground.json')).toBe(true);
    doc.markSaved(['tilesets/ground.json']);

    doc.editTileset('ground', 'Change tile collision', (t) => (t.tiles!['3'] = { solid: 'solid' }));
    expect(doc.undoLabel).toBe('Change tile collision');
    expect(doc.pendingWrites().map((w) => w.path)).toEqual(['tilesets/ground.json']);
    doc.undo();
    expect(doc.bundle.tilesets.ground!.tiles).toEqual({});
    doc.redo();
    expect(doc.bundle.tilesets.ground!.tiles!['3']).toEqual({ solid: 'solid' });

    // Painting tiles is a scene edit: one undo step per stroke.
    doc.edit('Add tile layer', (s) => s.layers.push({ id: 't', name: 'Tiles', parallaxX: 1, parallaxY: 1, visible: true, instances: [], tiles: { tileset: 'ground', rows: [] } }));
    doc.begin('Paint tiles');
    doc.layer('t')!.tiles!.rows = ['0 1'];
    doc.layer('t')!.tiles!.rows = ['0 1 2'];
    doc.commit();
    doc.undo();
    expect(doc.layer('t')!.tiles!.rows).toEqual([]);
  });

  it('ignores edits that change nothing', () => {
    const doc = new ProjectDoc(bundle(), files);
    doc.edit('Nothing', () => {});
    expect(doc.canUndo).toBe(false);
    expect(doc.dirty.size).toBe(0);
  });

  it('records a whole drag as one undo step', () => {
    const doc = new ProjectDoc(bundle(), files);
    doc.begin('Move');
    for (let i = 0; i < 20; i++) {
      doc.find('h1')!.inst.x += 1;
      doc.preview();
    }
    doc.commit();
    expect(doc.find('h1')!.inst.x).toBe(28);
    doc.undo();
    expect(doc.find('h1')!.inst.x).toBe(8);
    expect(doc.canUndo).toBe(false);
  });

  it('a new edit clears the redo stack', () => {
    const doc = new ProjectDoc(bundle(), files);
    doc.edit('A', () => (doc.find('h1')!.inst.x = 1));
    doc.undo();
    doc.edit('B', () => (doc.find('h1')!.inst.x = 2));
    expect(doc.canRedo).toBe(false);
  });

  it('cancel restores the scene', () => {
    const doc = new ProjectDoc(bundle(), files);
    doc.begin('Move');
    doc.find('h1')!.inst.x = 999;
    doc.cancel();
    expect(doc.find('h1')!.inst.x).toBe(8);
    expect(doc.canUndo).toBe(false);
  });

  it('adds instances with unique ids, duplicates and moves layers', () => {
    const doc = new ProjectDoc(bundle(), files);
    const ids = new Set<string>();
    doc.edit('Paint', () => {
      for (let i = 0; i < 200; i++) ids.add(doc.addInstance('bg', 'tile', i * 16, 0).id);
    });
    expect(ids.size).toBe(200);
    expect(ids.has('t1')).toBe(false);

    doc.setSelection(['h1']);
    doc.edit('Duplicate', () => doc.duplicateSelection(16, 0));
    const [copyId] = [...doc.selection];
    expect(copyId).not.toBe('h1');
    expect(doc.find(copyId!)!.inst.x).toBe(24);

    doc.edit('Layer', () => doc.moveToLayer([copyId!], 'bg'));
    expect(doc.find(copyId!)!.layer.id).toBe('bg');
  });

  it('reports files to save and clears them once saved', () => {
    const doc = new ProjectDoc(bundle(), files);
    doc.edit('Move', () => (doc.find('h1')!.inst.y = 50));
    const writes = doc.pendingWrites();
    expect(writes.map((w) => w.path)).toEqual(['scenes/s.json']);
    expect((writes[0]!.data as { id: string }).id).toBe('s');
    doc.markSaved(writes.map((w) => w.path));
    expect(doc.dirty.size).toBe(0);
  });
});

describe('ProjectDoc: sheets, project and objects', () => {
  it('creates an event sheet for a scene on demand, saved with the scene', () => {
    const doc = new ProjectDoc(bundle(), structuredClone(files));
    const sheet = doc.ensureSheet();
    expect(doc.scene.eventSheet).toBe(sheet.id);
    expect(doc.ensureSheet()).toBe(sheet); // only once
    expect(doc.pendingWrites().map((w) => w.path).sort()).toEqual([`events/${sheet.id}.json`, 'scenes/s.json']);
  });

  it('undoes sheet, project and object edits, each saving only its own file', () => {
    const doc = new ProjectDoc(bundle(), structuredClone(files));
    const sheet = doc.ensureSheet();
    doc.markSaved(doc.pendingWrites().map((w) => w.path));

    doc.editSheet(sheet.id, 'Add comment', (sh) => sh.events.push({ kind: 'comment', id: 'n1', text: 'hi' }));
    doc.editProject('Add global', (p) => (p.globals.Score = 0));
    doc.editObject('tile', 'Recolour', (o) => {
      if (o.kind === 'box') o.color = '#ff0000';
    });
    expect(doc.pendingWrites().map((w) => w.path).sort()).toEqual([`events/${sheet.id}.json`, 'objects/tile.json', 'project.json']);

    const project = doc.bundle.project;
    doc.undo();
    doc.undo();
    expect(doc.bundle.project.globals).toEqual({});
    expect(doc.bundle.project).toBe(project); // replaced in place, references stay valid
    doc.undo();
    expect(doc.sheet!.events).toEqual([]);
    doc.redo();
    expect(doc.sheet!.events).toHaveLength(1);
  });
});

describe('geometry', () => {
  it('computes bounds from origin and scale', () => {
    expect(bounds({ id: 'a', object: 'hero', x: 8, y: 16 }, hero)).toEqual({ left: 0, top: 0, right: 16, bottom: 16 });
    expect(bounds({ id: 'a', object: 'tile', x: 0, y: 0, scaleX: 2, scaleY: 0.5 }, tile)).toEqual({ left: 0, top: 0, right: 32, bottom: 8 });
  });

  it('hit-tests rotated objects precisely', () => {
    const inst = { id: 'r', object: 'tile', x: 0, y: 0, angle: 45 };
    expect(containsPoint(inst, tile, 0, 11)).toBe(true); // inside the rotated diamond
    expect(containsPoint(inst, tile, 10, 1)).toBe(false); // inside the unrotated box, outside the rotated one
  });

  it('picks the topmost instance', () => {
    const b = bundle();
    b.scenes.s!.layers[1]!.instances.push({ id: 'h2', object: 'hero', x: 8, y: 16 });
    expect(hitTest(b.scenes.s!, b.objects, 4, 4)?.id).toBe('h2');
    expect(hitTest(b.scenes.s!, b.objects, 4, 4, (l) => l === 'main')?.id).toBe('t1');
    expect(hitTest(b.scenes.s!, b.objects, 100, 100)).toBeUndefined();
  });

  it('finds instances in a marquee', () => {
    const b = bundle();
    const ids = instancesInRect(b.scenes.s!, b.objects, { left: -5, top: -5, right: 3, bottom: 3 }).map((i) => i.id);
    expect(ids.sort()).toEqual(['h1', 't1']);
  });

  it('places painted objects so their top-left fills the cell', () => {
    expect(cellPlacement(tile, 37, 5, 16)).toEqual({ x: 32, y: 0 });
    expect(cellPlacement(hero, 37, 5, 16)).toEqual({ x: 40, y: 16 }); // bottom-centre origin
  });

  it('snaps moved objects by their top-left corner', () => {
    expect(snapInstance({ id: 'a', object: 'hero', x: 27, y: 35 }, hero, 16)).toEqual({ x: 24, y: 32 });
  });
});

describe('isWritablePath', () => {
  it('allows only project data files', () => {
    expect(isWritablePath('scenes/level1.json')).toBe(true);
    expect(isWritablePath('objects/hero.json')).toBe(true);
    expect(isWritablePath('project.json')).toBe(true);
    expect(isWritablePath('../evil.json')).toBe(false);
    expect(isWritablePath('scenes/../../x.json')).toBe(false);
    expect(isWritablePath('/etc/passwd')).toBe(false);
    expect(isWritablePath('art/hero.png')).toBe(false);
    expect(isWritablePath('scenes\\x.json')).toBe(false);
    expect(isWritablePath('scenes/sub/x.json')).toBe(false);
    expect(isWritablePath('events/level1-events.json')).toBe(true);
  });
});
