import { createRoot } from 'react-dom/client';
import { PublishHub } from './PublishHub';
import './publish-hub.css';

const root = document.getElementById('root');
if (root) createRoot(root).render(<PublishHub basePath="" apiBase="/api" />);
