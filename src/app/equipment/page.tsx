import type { Metadata } from "next";
import Link from "next/link";
import {
  EQUIPMENT_CATEGORIES,
  EQUIPMENT_CATEGORY_LABELS,
  EQUIPMENT_CONDITION_LABELS,
  EQUIPMENT_STATUSES,
  EQUIPMENT_STATUS_LABELS,
  listDemoEquipment,
  type EquipmentCategory,
  type EquipmentStatus,
} from "@/lib/equipment/demo-equipment";

export const metadata: Metadata = {
  title: "Инвентарь оборудования | IOSIS",
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function firstValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function isEquipmentCategory(value: string): value is EquipmentCategory {
  return EQUIPMENT_CATEGORIES.some((category) => category === value);
}

function isEquipmentStatus(value: string): value is EquipmentStatus {
  return EQUIPMENT_STATUSES.some((status) => status === value);
}

export default async function EquipmentInventoryPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const query = firstValue(params.q).trim();
  const requestedCategory = firstValue(params.category);
  const requestedStatus = firstValue(params.status);
  const category = isEquipmentCategory(requestedCategory) ? requestedCategory : "";
  const status = isEquipmentStatus(requestedStatus) ? requestedStatus : "";
  const normalizedQuery = query.toLocaleLowerCase("ru");
  const equipment = listDemoEquipment().filter((item) => {
    if (category && item.category !== category) return false;
    if (status && item.status !== status) return false;
    if (!normalizedQuery) return true;

    const searchableText = [
      item.id,
      item.name,
      EQUIPMENT_CATEGORY_LABELS[item.category],
      EQUIPMENT_CONDITION_LABELS[item.condition],
      EQUIPMENT_STATUS_LABELS[item.status],
      item.currentHolderName ?? "",
      item.currentLocationName ?? "",
    ]
      .join(" ")
      .toLocaleLowerCase("ru");

    return searchableText.includes(normalizedQuery);
  });
  const hasFilters = Boolean(query || category || status);

  return (
    <main className="page-shell equipment-inventory-page" lang="ru">
      <header className="topbar equipment-topbar">
        <Link className="wordmark" href="/">
          IOSIS<span> / ОБОРУДОВАНИЕ</span>
        </Link>
        <span className="equipment-demo-tag">ДЕМОНСТРАЦИЯ</span>
      </header>

      <section className="welcome compact profile-head equipment-inventory-heading">
        <div>
          <p className="eyebrow">УЧЁТ ОБОРУДОВАНИЯ</p>
          <h1>Инвентарь</h1>
          <p className="subheading">
            Демонстрационные данные. Все записи, сотрудники и места хранения вымышлены.
          </p>
        </div>
        <Link className="button-primary equipment-add-button" href="/equipment/new">
          Добавить оборудование
        </Link>
      </section>

      <form className="equipment-filters" action="/equipment" method="get">
        <label className="equipment-filter-field equipment-search-field">
          <span>Поиск</span>
          <input
            autoComplete="off"
            name="q"
            placeholder="Название, номер, держатель или место"
            type="search"
            defaultValue={query}
          />
        </label>
        <label className="equipment-filter-field">
          <span>Категория</span>
          <select name="category" defaultValue={category}>
            <option value="">Все категории</option>
            {EQUIPMENT_CATEGORIES.map((itemCategory) => (
              <option key={itemCategory} value={itemCategory}>
                {EQUIPMENT_CATEGORY_LABELS[itemCategory]}
              </option>
            ))}
          </select>
        </label>
        <label className="equipment-filter-field">
          <span>Статус</span>
          <select name="status" defaultValue={status}>
            <option value="">Все статусы</option>
            {EQUIPMENT_STATUSES.map((itemStatus) => (
              <option key={itemStatus} value={itemStatus}>
                {EQUIPMENT_STATUS_LABELS[itemStatus]}
              </option>
            ))}
          </select>
        </label>
        <div className="equipment-filter-actions">
          <button className="button-primary" type="submit">
            Найти
          </button>
          {hasFilters && (
            <Link className="button-secondary" href="/equipment">
              Сбросить
            </Link>
          )}
        </div>
      </form>

      <p className="equipment-inventory-count" aria-live="polite">
        Найдено: {equipment.length}
      </p>

      {equipment.length > 0 ? (
        <section className="equipment-inventory-grid" aria-label="Список оборудования">
          {equipment.map((item) => (
            <article className="equipment-item-card" key={item.id}>
              <div className="equipment-item-topline">
                <Link className="equipment-item-id" href={`/equipment/${item.id}`}>
                  {item.id}
                </Link>
                <span className={`equipment-item-status equipment-item-status-${item.status.toLowerCase()}`}>
                  {EQUIPMENT_STATUS_LABELS[item.status]}
                </span>
              </div>
              <div className="equipment-item-title">
                <span>{EQUIPMENT_CATEGORY_LABELS[item.category]}</span>
                <h2>{item.name}</h2>
              </div>
              <dl className="equipment-item-details">
                <div>
                  <dt>Состояние</dt>
                  <dd>{EQUIPMENT_CONDITION_LABELS[item.condition]}</dd>
                </div>
                <div>
                  <dt>Текущий держатель</dt>
                  <dd>{item.currentHolderName ?? "Не назначен"}</dd>
                </div>
                <div>
                  <dt>Текущее местоположение</dt>
                  <dd>{item.currentLocationName ?? "Не указано"}</dd>
                </div>
              </dl>
            </article>
          ))}
        </section>
      ) : (
        <section className="equipment-inventory-empty">
          <h2>Оборудование не найдено</h2>
          <p>Измените запрос или выберите другие фильтры.</p>
        </section>
      )}

      <footer className="page-footer equipment-footer">
        ОПЕРАЦИОННЫЙ ЦЕНТР IOSIS <span>ДЕМОНСТРАЦИОННЫЕ ДАННЫЕ</span>
      </footer>
    </main>
  );
}
