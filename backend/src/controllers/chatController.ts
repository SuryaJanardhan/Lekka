import { Request, Response } from 'express';
import { ChatService } from '../services/chatService';

export class ChatController {
  public static async sendMessage(req: Request, res: Response) {
    try {
      const { message, sessionId = 'default_user', clientState, history, context } = req.body;
      if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ success: false, error: 'A valid message string is required' });
      }

      const result = await ChatService.processChatMessage({
        sessionId,
        userMessage: message.trim(),
        clientState,
        history, context
      });

      res.json({
        success: true,
        data: {
          reply: result.reply,
          toolUsed: result.toolUsed || null,
          aiCalls: result.aiCalls ?? 0,
          context: 'context' in result ? result.context : null
        }
      });
    } catch (error: any) {
      const status = error.status >= 400 && error.status <= 599 ? error.status : 500;
      console.error('[Chat] Request failed', { status, code: error.code, retryAfter: error.retryAfter });
      if (status === 429 && error.retryAfter) {
        res.setHeader('Retry-After', String(error.retryAfter));
      }
      res.status(status).json({
        success: false,
        error: error.message || 'AI request failed',
        ...(error.code ? { code: error.code } : {}),
        ...(error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {})
      });
    }
  }

  public static clearHistory(req: Request, res: Response) {
    const { sessionId = 'default_user' } = req.body;
    ChatService.clearSessionHistory(sessionId);
    res.json({ success: true, message: 'Chat history cleared successfully' });
  }
}
