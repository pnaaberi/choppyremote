// Small DOM helpers. Text always goes in through textContent, never as HTML.

export function byId(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element #${id}`);
  return element;
}

// el('button', { class: 'button', text: 'Retry', type: 'button' }, [child, ...])
export function el(tag, properties = {}, children = []) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(properties)) {
    if (name === 'class') element.className = value;
    else if (name === 'text') element.textContent = value;
    else element.setAttribute(name, value);
  }
  element.append(...children);
  return element;
}

// Resolves a spacing token (defined in rem) to pixels for measured layout.
export function tokenPixels(name) {
  const style = getComputedStyle(document.documentElement);
  return parseFloat(style.getPropertyValue(name)) * parseFloat(style.fontSize);
}

export async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
