import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './index.css';

// Follows the OS theme; shadcn's dark tokens hang off the .dark class.
const dark = matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => document.documentElement.classList.toggle('dark', dark.matches);
applyTheme();
dark.addEventListener('change', applyTheme);

createRoot(document.getElementById('root')).render(<App />);
