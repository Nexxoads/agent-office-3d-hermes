import type { Locale } from '../state/store.ts';

/** Strings owned by the 3D office module (fallback screens). */
const STRINGS = {
  en: {
    noWebglTitle: '3D view unavailable',
    noWebglBody: 'Your browser or device does not support WebGL, so the 3D office cannot be displayed. Try a recent version of Chrome, Edge, Firefox or Safari with hardware acceleration enabled.',
    crashTitle: 'The 3D office hit a problem',
    crashBody: 'Something went wrong while rendering the scene. Your agents are still being tracked.',
    contextLostBody: 'The graphics context was lost (the GPU may have been reset).',
    retry: 'Reload 3D view',
    canvasLabel: '3D office with your agents',
  },
  es: {
    noWebglTitle: 'Vista 3D no disponible',
    noWebglBody: 'Tu navegador o dispositivo no admite WebGL, así que no se puede mostrar la oficina 3D. Prueba con una versión reciente de Chrome, Edge, Firefox o Safari con la aceleración por hardware activada.',
    crashTitle: 'La oficina 3D tuvo un problema',
    crashBody: 'Algo salió mal al dibujar la escena. Tus agentes siguen siendo monitorizados.',
    contextLostBody: 'Se perdió el contexto gráfico (es posible que la GPU se haya reiniciado).',
    retry: 'Recargar la vista 3D',
    canvasLabel: 'Oficina 3D con tus agentes',
  },
  'pt-BR': {
    noWebglTitle: 'Visualização 3D indisponível',
    noWebglBody: 'Seu navegador ou dispositivo não suporta WebGL, então o escritório 3D não pode ser exibido. Tente uma versão recente do Chrome, Edge, Firefox ou Safari com aceleração de hardware ativada.',
    crashTitle: 'O escritório 3D encontrou um problema',
    crashBody: 'Algo deu errado ao renderizar a cena. Seus agentes continuam sendo monitorados.',
    contextLostBody: 'O contexto gráfico foi perdido (a GPU pode ter sido reiniciada).',
    retry: 'Recarregar visualização 3D',
    canvasLabel: 'Escritório 3D com seus agentes',
  },
} satisfies Record<Locale, Record<string, string>>;

export type OfficeStringKey = keyof (typeof STRINGS)['en'];

export function officeString(locale: Locale, key: OfficeStringKey): string {
  return (STRINGS[locale] ?? STRINGS.en)[key];
}
