// Copiez ce fichier en « config.js » (ignoré par git), renseignez vos valeurs,
// puis rechargez l'extension dans chrome://extensions.
// Uniquement des identifiants clients publics : aucun secret ici.
//
// Le secret client Asana ne doit PAS être mis ici : il se saisit dans la
// popup de l'extension et reste dans le stockage local du navigateur.
//
// L'ID client Google ne peut pas être lu depuis ce fichier :
// chrome.identity.getAuthToken le lit exclusivement dans manifest.json
// (clé oauth2.client_id).
self.EXTENSION_CONFIG = {
  // Asana Developer Console > votre application > OAuth > Client ID
  ASANA_CLIENT_ID: 'VOTRE_ID_CLIENT_ASANA',
};
