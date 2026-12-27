import vendor from '../../../vendor/maitian-publisher/lib/platforms/douyin.js';
import { wrapTextAdapter } from './text-verify.mjs';
export default wrapTextAdapter(vendor, { name: '抖音', box: `document.querySelector('.editor-kit-container[contenteditable=true]')`, field: 'body', topics: true });
