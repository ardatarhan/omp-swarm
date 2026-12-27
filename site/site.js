const command = document.querySelector('#command');
const copy = document.querySelector('#copy');
const feedback = document.querySelector('#feedback');
let resetCopy;

copy.hidden = false;
copy.addEventListener('click', async () => {
  clearTimeout(resetCopy);
  const label = copy.querySelector('span');
  label.textContent = 'Copy';
  feedback.textContent = '';
  try {
    await navigator.clipboard.writeText(command.textContent);
  } catch {
    const selection = window.getSelection();
    selection.selectAllChildren(command);
    feedback.textContent = 'Command selected. Use your device’s Copy action.';
    return;
  }
  label.textContent = 'Copied';
  feedback.textContent = 'Install command copied.';
  resetCopy = setTimeout(() => {
    label.textContent = 'Copy';
    feedback.textContent = '';
  }, 2200);
});

const views = document.querySelector('.views');
const image = document.querySelector('figure img');
const expand = document.querySelector('#expand');
const caption = document.querySelector('#caption');
const captures = {
  board: { src: image.getAttribute('src'), alt: image.alt, caption: caption.innerHTML },
  dispatch: {
    src: './media/dispatch.gif',
    alt: 'The coordinator assigns work to frontend, backend, QA and review. The reviewer reports a missing order ID.',
    caption: 'The coordinator splits a <code>/swarm</code> goal into four assignments. A reviewer flags a blocker.',
  },
  inspect: {
    src: './media/inspect.gif',
    alt: 'Opening the blocked reviewer, expanding frontend tool history, then filtering the board by author.',
    caption: 'Press <kbd>o</kbd> to inspect an agent, <kbd>Esc</kbd> to return and <kbd>p</kbd> to filter by author.',
  },
  dashboard: {
    src: './media/dashboard.webp',
    alt: 'Local dashboard with a blocked review, a searchable feed and a graph of messages between agents.',
    caption: 'Open <code>/swarm web</code> to trace a blocker in the read-only dashboard. Pause the view without stopping the team.',
  },
};

views.hidden = false;
for (const button of views.children) {
  button.addEventListener('click', () => {
    const stop = button.querySelector('span') && button.getAttribute('aria-pressed') === 'true';
    const view = stop ? 'board' : button.dataset.view;
    for (const option of views.children) {
      const active = option.dataset.view === view;
      option.setAttribute('aria-pressed', String(active));
      const action = option.querySelector('span');
      if (action) action.textContent = active ? 'Stop' : 'Play';
    }
    const capture = captures[view];
    image.src = expand.href = capture.src;
    image.alt = capture.alt;
    caption.innerHTML = capture.caption;
  });
}
