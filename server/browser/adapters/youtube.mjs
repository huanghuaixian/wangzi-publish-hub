import vendor from '../../../vendor/maitian-publisher/lib/platforms/youtube.js';
import { wrapTextAdapter } from './text-verify.mjs';
export default wrapTextAdapter(vendor, { name: 'YouTube', box: `[...document.querySelectorAll('#textbox[contenteditable]')][1]`, field: 'desc', refill: false });
