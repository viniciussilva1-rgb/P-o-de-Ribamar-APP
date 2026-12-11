<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/drive/1TnjWZIc_Tx2UCaJ5IphHO_1Zhg5G7wes

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Automação de entregas (15h Portugal)

- Existe uma Cloud Function agendada para **15:00 (Europe/Lisbon)**.
- Ela marca como **entregues** as entregas do dia que ainda estiverem em `pending`.
- Para clientes com frequência de pagamento **Diário**, também marca como **pago automaticamente**.
