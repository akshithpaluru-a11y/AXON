import { createRoot } from 'react-dom/client';
import App from './App';
import { startStore } from './lib/store';
import './styles.css';

startStore();
createRoot(document.getElementById('root')!).render(<App />);
