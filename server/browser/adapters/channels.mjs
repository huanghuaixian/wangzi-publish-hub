import vendor from '../../../vendor/maitian-publisher/lib/platforms/channels.js';
import { wrapTextAdapter } from './text-verify.mjs';
export default wrapTextAdapter(vendor, { name: '视频号', box: `document.querySelector('wujie-app')?.shadowRoot?.querySelector('.input-editor')`, field: 'body', topics: true });
