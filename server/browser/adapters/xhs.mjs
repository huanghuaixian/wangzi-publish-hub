import vendor from '../../../vendor/maitian-publisher/lib/platforms/xhs.js';
import { wrapTextAdapter } from './text-verify.mjs';
export default wrapTextAdapter(vendor, { name: '小红书', box: `document.querySelector('.tiptap.ProseMirror')`, field: 'body', topics: true });
