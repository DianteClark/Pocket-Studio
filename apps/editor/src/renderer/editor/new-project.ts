import type { LoadResponse, PocketBridge, TemplateInfo } from '../../shared/api.js';

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]) => {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
};

const ART: Record<string, string> = { platformer: '🏃', topdown: '🗺️', blank: '▢' };

/**
 * "New project": pick a starter, name it, create. Opens straight into the
 * editor with something you can play with F5.
 */
export async function openNewProjectDialog(bridge: PocketBridge, onCreated: (res: LoadResponse) => void) {
  const [templates, defaultParent] = await Promise.all([bridge.templates(), bridge.defaultLocation()]);
  let chosen: TemplateInfo = templates[0]!;
  let parent = defaultParent;

  const backdrop = h('div', { className: 'modal-backdrop' });
  const modal = h('div', { className: 'modal new-project', role: 'dialog' });
  backdrop.append(modal);
  document.body.append(backdrop);
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') close();
    if (e.key === 'Enter' && !(e.target as HTMLElement).matches('button')) {
      e.preventDefault();
      void create();
    }
  };
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) close();
  });

  const cards = h('div', { className: 'template-cards' });
  const name = h('input', { className: 'field-input', value: 'My Game', spellcheck: false }) as HTMLInputElement;
  const where = h('div', { className: 'location mono', title: parent }, parent);
  const msg = h('div', { className: 'field-msg' });
  const createBtn = h('button', { className: 'btn primary', textContent: 'Create' });
  const change = h('button', { className: 'btn small', textContent: 'Change…' });

  for (const t of templates) {
    const card = h(
      'button',
      { className: `template-card${t === chosen ? ' active' : ''}` },
      h('div', { className: 'template-art' }, ART[t.id] ?? '★'),
      h('div', { className: 'template-name' }, t.name),
      h('div', { className: 'template-desc' }, t.description),
    );
    card.dataset.template = t.id;
    card.onclick = () => {
      chosen = t;
      for (const c of cards.children) c.classList.toggle('active', c === card);
      name.focus();
    };
    card.ondblclick = () => void create();
    cards.append(card);
  }

  change.onclick = async () => {
    const dir = await bridge.chooseLocation();
    if (dir) {
      parent = dir;
      where.textContent = dir;
      where.title = dir;
    }
  };

  async function create() {
    if (createBtn.disabled) return;
    createBtn.disabled = true;
    createBtn.textContent = 'Creating…';
    try {
      const res = await bridge.createProject({ template: chosen.id, parent, name: name.value.trim() || 'My Game' });
      close();
      onCreated(res);
    } catch (e) {
      msg.textContent = `Couldn't create the project: ${(e as Error).message}`;
      msg.className = 'field-msg bad';
      createBtn.disabled = false;
      createBtn.textContent = 'Create';
    }
  }
  createBtn.onclick = () => void create();
  const cancel = h('button', { className: 'btn', textContent: 'Cancel' });
  cancel.onclick = close;

  modal.append(
    h('div', { className: 'modal-header' }, h('div', {}, h('h2', {}, 'New project'), h('p', {}, 'Pick a starter. Every one is playable straight away: press F5.'))),
    h(
      'div',
      { className: 'modal-body' },
      cards,
      h('label', { className: 'field' }, h('span', {}, 'Name'), name),
      h('div', { className: 'field' }, h('span', {}, 'Saved in'), h('div', { className: 'location-row' }, where, change)),
      msg,
    ),
    h('div', { className: 'modal-footer' }, cancel, createBtn),
  );
  name.select();
}
