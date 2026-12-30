/* Ícone do aplicativo escolhido pela pessoa. Roda no <head>, antes de o navegador ler o manifesto.
   Cada opção tem o próprio manifesto em /assets/icones/. */
(function () {
  var LISTA = [['marca', 'Marca'], ['vidro', 'Vidro'], ['vidro-claro', 'Vidro claro'], ['vidro-escuro', 'Vidro escuro'], ['claro', 'Claro'], ['escuro', 'Escuro'], ['aurora', 'Aurora'], ['black', 'Black']];
  var K = 'p360.icone', lido = null;
  try { lido = localStorage.getItem(K); } catch (e) { /* sem armazenamento */ }
  function existe(s) { return LISTA.some(function (x) { return x[0] === s; }); }
  var atual = existe(lido) ? lido : 'marca';
  function aplica(s) {
    var m = document.querySelector('link[rel=manifest]'), a = document.querySelector('link[rel=apple-touch-icon]');
    if (m) m.href = s === 'marca' ? '/manifest.webmanifest' : '/assets/icones/' + s + '.webmanifest';
    if (a) a.href = '/assets/icones/' + s + '-iphone.png';
  }
  aplica(atual);
  window.p360Icone = {
    lista: LISTA,
    atual: function () { return atual; },
    usar: function (s) {
      if (!existe(s)) return;
      atual = s;
      try { localStorage.setItem(K, s); } catch (e) { /* vale só nesta visita */ }
      aplica(s);
    }
  };
})();
