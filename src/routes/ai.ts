import { Router } from "express";
import { GoogleGenAI } from "@google/genai";
import { env } from "../config/env.js";
import { menuItemsCol } from "../config/db.js";

const router = Router();

router.post("/menu-advisor", async (req, res, next) => {
  try {
    if (!env.geminiApiKey) {
      res.status(503).json({
        error: "AI Advisor Unavailable",
        message: "GEMINI_API_KEY is not configured. Normal menu browsing and ordering remain fully available.",
      });
      return;
    }

    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query || query.length > 500) {
      res.status(400).json({ error: "Bad Request", message: "Please provide a valid menu question." });
      return;
    }

    const approved = await menuItemsCol().find({ status: "approved" }).limit(20).toArray();
    const menuSummary = approved
      .map((i) => `- ${i.itemName} (${i.category}, $${i.price.toFixed(2)}, ${i.location})`)
      .join("\n");

    const ai = new GoogleGenAI({ apiKey: env.geminiApiKey });
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `You are PizzaHub's concise menu advisor. Recommend only from these approved dishes:\n${menuSummary}\n\nCustomer request: ${query}`,
    });

    res.json({ advice: response.text || "No recommendation available." });
  } catch (err) {
    next(err);
  }
});

export default router;
