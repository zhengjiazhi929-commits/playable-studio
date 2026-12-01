// The select holds the committed ID. The text field only filters its options.
export function attachModelSearch(row) {
  const select = row.querySelector('[name=modelChoice]');
  const input = row.querySelector('[name=modelSearch]');
  const popup = row.querySelector('.model-search-menu');
  const list = popup.querySelector('[role=listbox]');
  const empty = popup.querySelector('[role=status]');
  let query = '';
  let active = null;

  function highlight(option) {
    active?.classList.remove('active');
    active = option;
    if (active) {
      active.classList.add('active');
      input.setAttribute('aria-activedescendant', active.id);
    } else input.removeAttribute('aria-activedescendant');
  }

  function filter() {
    const previouslyActive = active?.textContent;
    const needle = query.trim().toLowerCase();
    const items = document.createDocumentFragment();
    let nextActive = null;
    for (const source of select.options) {
      if (!source.value || !source.value.toLowerCase().includes(needle)) continue;
      const option = document.createElement('div');
      option.id = list.id + '-' + source.index;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(source.selected));
      option.textContent = source.value;
      if (source.value === previouslyActive) nextActive = option;
      items.append(option);
    }
    list.replaceChildren(items);
    highlight(nextActive);
    empty.hidden = Boolean(list.childElementCount);
    empty.textContent = needle ? '没有匹配的模型' : '暂无可选模型';
    const rect = input.getBoundingClientRect(), bounds = row.closest('dialog').getBoundingClientRect();
    const below = bounds.bottom - rect.bottom - 10, above = rect.top - bounds.top - 10;
    const upwards = below < 110 && above > below;
    popup.classList.toggle('above', upwards);
    popup.style.maxHeight = Math.min(240, Math.max(52, upwards ? above : below)) + 'px';
  }

  function open() {
    if (!popup.hidden || input.disabled) return;
    query = '';
    input.value = '';
    popup.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    filter();
  }

  function close() {
    popup.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    highlight(null);
    query = '';
    input.value = select.value;
    list.replaceChildren();
  }

  function choose(option) {
    if (!option) return;
    select.value = option.textContent;
    close();
    select.dispatchEvent(new Event('change', { bubbles: true }));
    input.select();
  }

  input.addEventListener('focus', open);
  input.addEventListener('click', open);
  input.addEventListener('blur', close);
  input.addEventListener('input', () => {
    // Typing immediately after a keyboard selection can start a new search without a focus event.
    const typed = input.value;
    open();
    input.value = query = typed;
    highlight(null);
    popup.scrollTop = 0;
    filter();
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && !popup.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close();
      input.select();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      open();
      const down = event.key === 'ArrowDown';
      const next = down ? active?.nextElementSibling : active?.previousElementSibling;
      highlight(next || active || (down ? list.firstElementChild : list.lastElementChild));
      active?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && !popup.hidden) {
      event.preventDefault();
      choose(active || list.firstElementChild);
    }
  });
  // Keep focus on the input while clicking an option or dragging the list's scrollbar.
  popup.addEventListener('mousedown', event => event.preventDefault());
  list.addEventListener('click', event => choose(event.target.closest('[role=option]')));

  return function sync(required) {
    const available = select.options.length > 1;
    input.disabled = !available && !required;
    input.placeholder = available ? '搜索或选择模型' : select.options[0].textContent;
    input.setAttribute('aria-required', String(required));
    input.setCustomValidity(required && !select.value ? '请从列表中选择一个模型。' : '');
    if (popup.hidden || !available) close();
    else filter();
  };
}
