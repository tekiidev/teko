// Posição da aura na tela (conta pura, sem Tauri, pra dar pra testar).

/** O desenho da aura fica a 44% da altura da janela (a legenda fica embaixo). */
export const ALTURA_DO_DESENHO = 0.44;

/**
 * Janela de `largura` x `altura` com o desenho da aura no meio da tela de `geo`
 * (tela_x, tela_y, tela_largura, tela_altura, como devolve o `aura_geometria`).
 * Não deixa passar da borda; o Rust confere de novo no `posicionar_aura`.
 */
export function centroDaTela(geo, largura, altura) {
  const w = Math.min(largura, geo.tela_largura);
  const h = Math.min(altura, geo.tela_altura);
  const x = geo.tela_x + (geo.tela_largura - w) / 2;
  const y = geo.tela_y + geo.tela_altura / 2 - h * ALTURA_DO_DESENHO;
  return {
    x,
    y: Math.min(Math.max(y, geo.tela_y), geo.tela_y + geo.tela_altura - h),
    largura: w,
    altura: h,
  };
}
