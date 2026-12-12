// Medidas normalizadas do MediaPipe. O detector só recebe pontos, nunca imagens.
const distancia = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const angulo = (m) => Math.atan2(m[9].y - m[0].y, m[9].x - m[0].x);
const aberta = (m) =>
  [8, 12, 16, 20].filter((i) => distancia(m[i], m[0]) > 1.05 * distancia(m[i - 2], m[0])).length >= 2;
const encosta = (p, q) =>
  [4, 8, 12, 16, 20].some((i) => [0, 5, 9, 13, 17].some((j) => distancia(p[i], q[j]) < 0.1));

export function criarDetectorGestos() {
  let inicioT = null,
    baseT = null,
    ultimoT = -Infinity;
  let juntasDesde = null,
    afastadasEm = -Infinity,
    desligouEm = -Infinity;
  let ultimoPar = -Infinity,
    distanciaPar = Infinity;

  return (maos, agora, { podeParar = true, podeAbrirMapa = true, aprovacao = false } = {}) => {
    const [a, b] = maos;
    if (b) {
      distanciaPar = distancia(a[9], b[9]);
      ultimoPar = agora;
    }
    // As palmas sobrepostas podem virar uma única mão por alguns quadros.
    const perdeuUma = a && !b && agora - ultimoPar < 400;
    const d = b || perdeuUma ? distanciaPar : Infinity;
    const perto = d < 0.2;
    const cruzadas = Boolean(b && Math.abs(Math.cos(angulo(a) - angulo(b))) < 0.87);
    const emT = cruzadas && (aberta(a) || aberta(b)) && (d < 0.33 || encosta(a, b) || encosta(b, a));
    const janela = baseT !== null && agora - ultimoT < 2500;
    if (!janela) baseT = null;

    if (cruzadas) {
      juntasDesde = null;
      afastadasEm = -Infinity;
    } else if (b && d > 0.3) {
      afastadasEm = agora;
    }
    if (!podeParar || cruzadas || d >= 0.16 || agora - desligouEm < 1500) {
      juntasDesde = null;
    } else if (b || juntasDesde !== null) {
      juntasDesde ??= agora;
      // Mesmo na janela do T, encostar as palmas pode cancelar a chamada.
      if (agora - juntasDesde >= 500 || (b && d < 0.12 && agora - afastadasEm < 2500)) {
        desligouEm = agora;
        juntasDesde = inicioT = baseT = null;
        afastadasEm = -Infinity;
        return { acao: 'parar', perto };
      }
    }
    if (aprovacao) {
      inicioT = baseT = null;
      const pinca = a && !b && !perdeuUma && distancia(a[4], a[8]) < 0.045;
      return { acao: pinca ? 'confirmar' : null, perto };
    }
    if (janela && b && !perto && d > baseT + 0.06 && podeAbrirMapa) {
      inicioT = baseT = null;
      return { acao: 'mapa', perto };
    }
    if (!emT) inicioT = null;
    else {
      inicioT ??= agora;
      if (agora - inicioT >= 350) {
        baseT = Math.min(baseT ?? d, d);
        ultimoT = agora;
        return { acao: janela ? null : 'chamar', t: true, perto };
      }
    }
    return { acao: null, t: janela, perto };
  };
}

// Guarda os primeiros quadros para não cortar o começo da frase de interrupção.
export function detectorInterrupcao() {
  let inicio = [];
  return (quadro, volume, piso) => {
    if (volume <= Math.max(0.035, piso * 4)) inicio = [];
    else inicio.push(quadro);
    if (inicio.length < 3) return null;
    const fala = inicio;
    inicio = [];
    return fala;
  };
}
