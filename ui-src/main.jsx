import { render } from 'preact';
import './styles/index.css';
import { App } from './App.jsx';

function mount() {
  const root = document.getElementById('app');
  if (!root) return;
  render(<App />, root);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true });
} else {
  mount();
}
