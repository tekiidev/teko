// Corta o texto em frases enquanto ele chega, pra voz começar antes da resposta terminar.
// Mesmas regras do frases() da voz.js: a primeira sai sozinha e curta; as seguintes
// juntam as muito curtas (cada pedido à voz clonada tem um custo fixo de tempo).

const FIM = /[.!?…]+["')\]]*\s/; // no meio do texto, só conta com espaço depois ("3.5" não corta)
const CURTA = 25;

export function criarCortador() {
  let buffer = '';
  let primeira = true;
  let guardada = ''; // frase curta esperando a próxima

  function soltar(frase, saida) {
    const f = frase.trim();
    if (!f) return;
    if (primeira) {
      primeira = false;
      // Primeira frase longa: corta na primeira vírgula, pra voz começar logo.
      const virgula = f.indexOf(', ');
      if (f.length > 60 && virgula > 8 && virgula < 90) {
        saida.push(f.slice(0, virgula + 1));
        guardada = f.slice(virgula + 2);
        if (guardada.length >= CURTA) { saida.push(guardada); guardada = ''; }
        return;
      }
      saida.push(f);
      return;
    }
    const junta = guardada ? `${guardada} ${f}` : f;
    if (junta.length < CURTA) { guardada = junta; return; }
    guardada = '';
    saida.push(junta);
  }

  return {
    /** Recebe um pedaço do texto e devolve as frases que já dá pra falar. */
    adicionar(texto) {
      buffer += texto;
      const saida = [];
      let m;
      while ((m = FIM.exec(buffer))) {
        const fim = m.index + m[0].length;
        soltar(buffer.slice(0, fim), saida);
        buffer = buffer.slice(fim);
      }
      // Primeira frase sem ponto ainda, mas já longa: corta na vírgula pra não esperar.
      if (primeira && buffer.length > 60) {
        const virgula = buffer.indexOf(', ');
        if (virgula > 8 && virgula < 90) {
          primeira = false;
          saida.push(buffer.slice(0, virgula + 1).trim());
          buffer = buffer.slice(virgula + 2);
        }
      }
      return saida;
    },
    /** Fim da resposta: o que sobrou (inclusive a frase curta guardada). */
    terminar() {
      const resto = [guardada, buffer.trim()].filter(Boolean).join(' ');
      guardada = '';
      buffer = '';
      return resto;
    },
  };
}
