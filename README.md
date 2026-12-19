# StreamLoop Studio — Serveur YouTube Live 24/7 & Programmé
[[https://render.com/images/deploy-to-render-button.svg]](https://render.com/deploy?repo=https://github.com/fatimabarham1820/streamloop-studio)

Ce dossier contient le site web **et** le serveur Node.js + FFmpeg qui diffuse réellement vos vidéos en direct sur YouTube Live via RTMP (en boucle 24/7 ou programmé à une date précise).

## Prérequis
1. **Node.js** (v18 ou plus) : https://nodejs.org
2. **FFmpeg** installé et accessible dans le terminal (`ffmpeg -version`) :
   - **Windows** : `winget install Gyan.FFmpeg`
   - **Ubuntu / Debian (VPS)** : `sudo apt update && sudo apt install -y ffmpeg`
   - **macOS** : `brew install ffmpeg`

## Installation et lancement
```bash
npm install
npm start
```

Ouvrez ensuite votre navigateur sur : **http://localhost:3000**

## Comment diffuser en direct sur YouTube
1. Ouvrez **YouTube Studio** → **Passer au direct** → copiez votre **Clé de flux** (Stream Key).
2. Collez-la dans le champ **Clé de flux** de StreamLoop Studio.
3. Importez vos vidéos (MP4, MOV, MKV) dans la file de lecture.
4. Choisissez **En boucle** (pour un live 24/7) ou **Programmé** (pour un démarrage/arrêt automatique).
5. Cliquez sur **Lancer le streaming** : FFmpeg démarre et envoie le flux directement vers YouTube Live.
