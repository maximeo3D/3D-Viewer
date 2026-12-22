const assetConfiguration = {
  "models": {
    "part_model": {
      "name": "Nouveau projet",
      "file": "model.bin",
      "format": "bin",
      "dataOffset": 66,
      "meshes": {
        "Diamond": {
          "slots": [
            "stones"
          ],
          "engraving": false,
          "file": "model.bin"
        },
        "Ring": {
          "slots": [
            "Metal"
          ],
          "engraving": false,
          "file": "model.bin"
        },
        "Sapphire": {
          "slots": [
            "Sapphire"
          ],
          "engraving": false,
          "file": "model.bin"
        }
      },
      "files": [
        {
          "file": "model.bin",
          "format": "bin"
        }
      ]
    }
  },
  "rules": [
    {
      "id": "regle",
      "label": "Règle",
      "options": [
        {
          "id": "option1",
          "label": "Option 1",
          "meshes": {
            "Ring": {
              "materials": {
                "Metal": "WhiteGold"
              }
            },
            "Diamond": {
              "materials": {
                "stones": "Diamond"
              }
            },
            "Sapphire": {
              "materials": {
                "Sapphire": "Sapphire"
              }
            }
          }
        }
      ]
    }
  ],
  "engravings": [],
  "fonts": [],
  "defaults": {
    "rules": {},
    "engravingText": "",
    "engravingFont": ""
  }
};
if (typeof module !== 'undefined' && module.exports) {
  module.exports = assetConfiguration;
} else {
  window.assetConfig = assetConfiguration;
}
