# Transalvador MultiView

Aplicativo desktop Electron que abre até oito instâncias reais e independentes do site público da Transalvador em uma única janela.

## Arquitetura

- Cada painel usa um `WebContentsView` próprio.
- Cada painel usa uma `partition` persistente separada: `persist:transalvador-panel-1` até `persist:transalvador-panel-8`.
- Os painéis suportam grades de 1, 2, 4, 6 e 8 instâncias.
- O layout usa 4 colunas × 2 linhas em monitores horizontais e 2 colunas × 4 linhas em janelas estreitas ou verticais.
- Telas cheias, maximização individual, recarga, navegação e limpeza de sessão são implementadas pelo processo principal.
- A aplicação não usa iframe, proxy HLS, extração de stream ou resolução automática de CAPTCHA.

## Executar no Windows

Requisitos:

- Node.js 22 ou superior
- Windows

```powershell
npm install
npm start
```

Para gerar o instalador e a versão portátil:

```powershell
npm run dist
npm run dist:portable
```
