import { describe, expect, it } from 'vitest';
import {
  extractTemplateVariables,
  hasTemplateVariables,
  renderTemplate,
} from '../src/template.js';

describe('template utilities', () => {
  it('extracts unique variable names in order of appearance', () => {
    expect(
      extractTemplateVariables(
        'Здравствуйте, {{ name }}! Заказ {{order_id}} готов. Код: {{CODE}}, повторим для {{NAME}}.',
      ),
    ).toEqual(['name', 'order_id', 'CODE']);

    expect(extractTemplateVariables('Без переменных')).toEqual([]);
    expect(extractTemplateVariables('Пустые скобки {{}} и {{   }}')).toEqual([]);
  });

  it('detects presence of template variables', () => {
    expect(hasTemplateVariables('Код: {{code}}')).toBe(true);
    expect(hasTemplateVariables('Обычный текст без переменных')).toBe(false);
    expect(hasTemplateVariables('Пустые {{}}')).toBe(false);
    expect(hasTemplateVariables('Пробелы {{   }}')).toBe(false);
  });

  it('leaves empty or whitespace-only braces untouched and preserves non-empty duplicate keys', () => {
    expect(renderTemplate('Тест {{   }} {{name}}', { name: 'Ольга' })).toEqual({
      text: 'Тест {{   }} Ольга',
      missingVars: [],
    });

    expect(
      renderTemplate('Привет, {{name}}!', {
        Name: 'Анна',
        name: '   ',
      }),
    ).toEqual({
      text: 'Привет, Анна!',
      missingVars: [],
    });
  });

  it('renders variables with case-insensitive trimmed key matching', () => {
    const result = renderTemplate(
      'Привет, {{ Name }}! Ваш заказ #{{ORDER_ID}} — код {{ code }}.',
      {
        ' name ': 'Иван',
        order_id: '4521',
        Code: ' 9988 ',
      },
    );

    expect(result).toEqual({
      text: 'Привет, Иван! Ваш заказ #4521 — код 9988.',
      missingVars: [],
    });
  });

  it('reports missing or empty variables without duplicates', () => {
    const result = renderTemplate(
      'Привет, {{name}}! Код: {{code}}. Повтор: {{NAME}} и {{city}}.',
      {
        name: '   ',
        code: '1234',
      },
    );

    expect(result).toEqual({
      text: 'Привет, ! Код: 1234. Повтор:  и .',
      missingVars: ['name', 'city'],
    });
  });

  it('supports Cyrillic variable names', () => {
    const result = renderTemplate('Уважаемый {{Имя}}, ваш баланс {{Сумма}}.', {
      имя: 'Алексей',
      СУММА: '500 ₽',
    });

    expect(result).toEqual({
      text: 'Уважаемый Алексей, ваш баланс 500 ₽.',
      missingVars: [],
    });
  });
});
