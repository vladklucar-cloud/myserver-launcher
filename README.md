# 🎮 MyServer Launcher

Власний лаунчер для Minecraft сервера на базі Electron.

---

## 📁 Структура проєкту

```
mc-launcher/
├── main.js        ← Electron головний процес (Node.js)
├── preload.js     ← Міст між renderer та main
├── renderer.js    ← Логіка UI
├── index.html     ← Інтерфейс лаунчера
├── modpack.json   ← Приклад файлу модпаку (потрібно хостити на сервері)
└── package.json   ← Залежності
```

---

## 🚀 Встановлення та запуск

### 1. Встанови Node.js
Завантаж з https://nodejs.org (версія 18+)

### 2. Встанови залежності
```bash
cd mc-launcher
npm install
```

### 3. Запусти лаунчер
```bash
npm start
```

---

## ⚙️ Налаштування під свій сервер

### Крок 1: Відредагуй modpack.json

Завантаж свої моди кудись (наприклад, GitHub Releases або власний сервер):
```json
{
  "name": "МійСервер Modpack",
  "version": "1.0.0",
  "minecraft": "1.20.1",
  "mods": [
    {
      "name": "Назва моду",
      "filename": "mod.jar",
      "url": "https://посилання-на-мод.jar"
    }
  ]
}
```

### Крок 2: Захости modpack.json

Варіанти:
- **GitHub**: Завантаж у репо → Raw URL буде `https://raw.githubusercontent.com/user/repo/main/modpack.json`
- **Власний сервер**: Наприклад `https://myserver.ua/modpack.json`
- **Google Drive**: Файл → Поширити → отримати пряме посилання

### Крок 3: Зміни назву та брендинг

У `index.html` знайди та заміни:
- `MyServer Launcher` → назва твого сервера
- IP у блоку новин
- Кольори у CSS змінних (`:root { --green: ... }`)

---

## 🏗️ Збірка .exe / .dmg / .AppImage

```bash
# Тільки для поточної платформи
npm run build

# Результат у папці dist/
```

> Для збірки під Windows потрібен Windows або Wine.
> Для збірки під Mac потрібен macOS.

---

## 🔧 Часті питання

**Де зберігаються налаштування?**
У `localStorage` (всередині Electron — у папці userData).

**Як додати власне фонове зображення?**
У `index.html` знайди `.play-hero` і додай `background-image: url('./assets/bg.png')`.

**Як перевіряти статус сервера?**
Відредагуй функцію `checkServerStatus()` у `renderer.js` та підключи API:
```javascript
const r = await fetch('https://api.mcstatus.io/v2/status/java/твій.сервер.ua');
const data = await r.json();
// data.online — true/false
```

---

## 📦 Що використовується

| Бібліотека | Для чого |
|---|---|
| Electron | Рамка програми (вікно, OS-інтеграція) |
| minecraft-launcher-core | Запуск Minecraft |
| msmc | Авторизація Microsoft |
| node-fetch | HTTP-запити |
| fs-extra | Робота з файлами |
| extract-zip | Розпакування архівів |

---

Зроблено з ❤️ для Minecraft серверів
