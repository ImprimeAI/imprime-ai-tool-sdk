import { createToolEmbedBridge } from '@imprimeai/tool-core';
import './style.css';

createToolEmbedBridge({
  toolId: 'sample-embed',
  onInit: () => {
    document.getElementById('app')!.textContent = 'pronto';
  },
  onGenerate: async () => ({ name: 'Vazio', plates: [] }),
});
