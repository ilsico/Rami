# Rami — compteur de points partagé

PWA pour compter les points au rami, synchronisée en direct entre plusieurs téléphones (Firebase Realtime Database + connexion anonyme).

## Fonctionnement

- **Un compteur permanent** : chaque manche s'ajoute au total, le plus petit total mène.
- **Soirées** : les manches sont regroupées par soirée (de 6 h à 6 h le lendemain), avec le gagnant de chaque soirée.
- **Saisie** : clavier « Cartes » (As 11, 2 à 10, V/D/R 10, Joker 20) ou « Chiffres », bouton « A fini · 0 ».
- **Correction** : touche une manche (Tableau ou Historique) pour la modifier ou la supprimer.
- **Joueurs** : renommer, changer la couleur, ajouter (démarre avec le score du dernier), retirer sans perdre l'historique.
- **Partage** : un code de 6 caractères. Quiconque a le code peut lire et écrire dans ce compteur.

Le barème se change en haut de `public/app.js` (constante `CARDS`).

## Structure

```
public/            fichiers de l'appli (servis par Firebase Hosting)
  index.html
  app.js           toute la logique + config Firebase
  style.css
  sw.js            service worker (ouverture hors ligne)
  manifest.webmanifest
  icons/
database.rules.json  règles de sécurité de la base
firebase.json        config Hosting + règles
.firebaserc          projet Firebase : rami-6968b
```

## Mise en ligne (sur ton PC, une seule fois)

1. Installe Node.js (version LTS) : https://nodejs.org
2. Dans un terminal :
   ```
   npm install -g firebase-tools
   firebase login
   ```
3. Dans le dossier `rami` :
   ```
   firebase deploy
   ```
   Cela publie l'appli **et** les règles de sécurité. L'adresse sera : https://rami-6968b.web.app

Pour une mise à jour : modifie les fichiers, puis `firebase deploy` à nouveau.
Pense à changer `CACHE = "rami-v1"` dans `sw.js` (v2, v3…) quand tu modifies l'appli, pour forcer la mise à jour sur les téléphones.

## Installer sur iPhone

1. Ouvre https://rami-6968b.web.app dans **Safari**.
2. Partager → **Sur l'écran d'accueil**.
3. Ouvre l'appli depuis l'icône, puis crée le compteur (ou entre le code reçu).

L'appli installée et Safari n'ont pas la même mémoire : crée/rejoins le compteur **depuis l'appli installée**.

## Données (Realtime Database)

```
groups/{CODE}
  createdAt
  members/{uid}: true
  players/{id}: { name, color, order, start, hidden? }
  rounds/{id}:  { ts, scores: { playerId: points }, by }
```
