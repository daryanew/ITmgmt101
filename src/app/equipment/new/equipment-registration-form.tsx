"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import {
  EQUIPMENT_CATEGORIES,
  EQUIPMENT_CATEGORY_LABELS,
  EQUIPMENT_CONDITIONS,
  EQUIPMENT_CONDITION_LABELS,
  EQUIPMENT_STATUSES,
  EQUIPMENT_STATUS_LABELS,
} from "@/lib/equipment/demo-equipment";

const requiredFields = [
  "name",
  "category",
  "brand",
  "model",
  "condition",
  "currentLocation",
  "status",
] as const;

type RequiredField = (typeof requiredFields)[number];
type FieldErrors = Partial<Record<RequiredField, string>>;

export function EquipmentRegistrationForm() {
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState("");

  function clearFieldError(field: RequiredField) {
    setErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    setMessage("");
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const nextErrors: FieldErrors = {};

    for (const field of requiredFields) {
      if (!String(formData.get(field) ?? "").trim()) {
        nextErrors[field] = "Заполните это обязательное поле.";
      }
    }

    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setMessage("Проверьте обязательные поля формы.");
      return;
    }

    setMessage("Форма проверена, но оборудование не сохранено: требуется подключение базы данных.");
  }

  return (
    <form
      action="/equipment/new"
      className="equipment-registration-form"
      method="post"
      noValidate
      onSubmit={handleSubmit}
    >
      <section className="equipment-form-section" aria-labelledby="equipment-form-main-heading">
        <div className="equipment-form-section-heading">
          <div>
            <p className="eyebrow">ДАННЫЕ ОБОРУДОВАНИЯ</p>
            <h2 id="equipment-form-main-heading">Основная информация</h2>
          </div>
          <span className="equipment-form-required-note">* Обязательные поля</span>
        </div>

        <div className="equipment-form-grid">
          <label className="equipment-form-field equipment-form-field-wide" htmlFor="equipment-name">
            <span>Название оборудования *</span>
            <input
              id="equipment-name"
              name="name"
              maxLength={120}
              required
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? "equipment-name-error" : undefined}
              onChange={() => clearFieldError("name")}
            />
            {errors.name && <span className="equipment-form-error" id="equipment-name-error">{errors.name}</span>}
          </label>

          <label className="equipment-form-field" htmlFor="equipment-category">
            <span>Категория *</span>
            <select
              id="equipment-category"
              name="category"
              defaultValue=""
              required
              aria-invalid={Boolean(errors.category)}
              aria-describedby={errors.category ? "equipment-category-error" : undefined}
              onChange={() => clearFieldError("category")}
            >
              <option value="" disabled>Выберите категорию</option>
              {EQUIPMENT_CATEGORIES.map((category) => (
                <option key={category} value={category}>
                  {EQUIPMENT_CATEGORY_LABELS[category]}
                </option>
              ))}
            </select>
            {errors.category && <span className="equipment-form-error" id="equipment-category-error">{errors.category}</span>}
          </label>

          <label className="equipment-form-field" htmlFor="equipment-condition">
            <span>Состояние *</span>
            <select
              id="equipment-condition"
              name="condition"
              defaultValue=""
              required
              aria-invalid={Boolean(errors.condition)}
              aria-describedby={errors.condition ? "equipment-condition-error" : undefined}
              onChange={() => clearFieldError("condition")}
            >
              <option value="" disabled>Выберите состояние</option>
              {EQUIPMENT_CONDITIONS.map((condition) => (
                <option key={condition} value={condition}>
                  {EQUIPMENT_CONDITION_LABELS[condition]}
                </option>
              ))}
            </select>
            {errors.condition && <span className="equipment-form-error" id="equipment-condition-error">{errors.condition}</span>}
          </label>

          <label className="equipment-form-field" htmlFor="equipment-brand">
            <span>Бренд *</span>
            <input
              id="equipment-brand"
              name="brand"
              maxLength={80}
              required
              aria-invalid={Boolean(errors.brand)}
              aria-describedby={errors.brand ? "equipment-brand-error" : undefined}
              onChange={() => clearFieldError("brand")}
            />
            {errors.brand && <span className="equipment-form-error" id="equipment-brand-error">{errors.brand}</span>}
          </label>

          <label className="equipment-form-field" htmlFor="equipment-model">
            <span>Модель *</span>
            <input
              id="equipment-model"
              name="model"
              maxLength={80}
              required
              aria-invalid={Boolean(errors.model)}
              aria-describedby={errors.model ? "equipment-model-error" : undefined}
              onChange={() => clearFieldError("model")}
            />
            {errors.model && <span className="equipment-form-error" id="equipment-model-error">{errors.model}</span>}
          </label>

          <label className="equipment-form-field" htmlFor="equipment-serial-number">
            <span>Серийный номер</span>
            <input id="equipment-serial-number" name="serialNumber" maxLength={100} />
            <span className="equipment-form-hint">Необязательное поле</span>
          </label>

          <label className="equipment-form-field equipment-form-field-wide" htmlFor="equipment-current-location">
            <span>Текущее местоположение *</span>
            <input
              id="equipment-current-location"
              name="currentLocation"
              maxLength={120}
              required
              aria-invalid={Boolean(errors.currentLocation)}
              aria-describedby={errors.currentLocation ? "equipment-location-error" : undefined}
              onChange={() => clearFieldError("currentLocation")}
            />
            {errors.currentLocation && <span className="equipment-form-error" id="equipment-location-error">{errors.currentLocation}</span>}
          </label>

          <label className="equipment-form-field equipment-form-field-wide" htmlFor="equipment-status">
            <span>Статус доступности *</span>
            <select
              id="equipment-status"
              name="status"
              defaultValue=""
              required
              aria-invalid={Boolean(errors.status)}
              aria-describedby={errors.status ? "equipment-status-error" : undefined}
              onChange={() => clearFieldError("status")}
            >
              <option value="" disabled>Выберите статус</option>
              {EQUIPMENT_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {EQUIPMENT_STATUS_LABELS[status]}
                </option>
              ))}
            </select>
            {errors.status && <span className="equipment-form-error" id="equipment-status-error">{errors.status}</span>}
          </label>
        </div>
      </section>

      <aside className="equipment-id-preview" aria-label="Предварительный инвентарный номер">
        <div>
          <span>Предварительный ID</span>
          <strong>EQ-00007</strong>
        </div>
        <p>Пока номер предварительный: без базы данных запись, постоянный ID, паспорт и QR-код не создаются.</p>
      </aside>

      {message && (
        <p className="equipment-form-message" role={Object.keys(errors).length ? "alert" : "status"}>
          {message}
        </p>
      )}

      <div className="equipment-form-actions">
        <button className="button-primary" type="submit">
          Сохранить оборудование
        </button>
        <Link className="button-secondary" href="/equipment">
          Отмена
        </Link>
      </div>
    </form>
  );
}
